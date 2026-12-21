import { HttpStatus } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { mock, MockProxy } from 'jest-mock-extended';
import { createHash, createHmac } from 'crypto';
import { Prisma } from '@prisma-gen/generated/client';

import { DatabaseService } from '@app/database/database.service';
import { TenantAwareService } from '@common/tenant-aware/tenant-aware.service';
import { TransactionEventEmitterService } from '@common/events/transaction-event-emitter.service';
import { AppLoggerService } from '@common/logging/app-logger.service';
import { BaseException } from '@common/exceptions/base.exceptions';
import { RedisService } from '@common/redis/redis.service';

import { ApiKeyType } from '@domains/api-key';

import { ApiKeyService } from './api-key.service';

const PEPPER = 'p'.repeat(40);
/** Keys issued before v5.2. */
const hmac = (raw: string): string => createHmac('sha256', PEPPER).update(raw).digest('hex');
/** v5.2 DB Model §3: the SHA-256 of the full key. */
const sha256 = (raw: string): string => createHash('sha256').update(raw).digest('hex');

describe('ApiKeyService', () => {
    let service: ApiKeyService;
    let prisma: MockProxy<DatabaseService>;
    let redis: MockProxy<RedisService>;
    let events: MockProxy<TransactionEventEmitterService>;
    let delegate: { findFirst: jest.Mock; create: jest.Mock; update: jest.Mock };
    let cache: Map<string, unknown>;

    const tenantId = 'tenant-123';
    const existing = {
        id: 'key-1',
        tenantId,
        label: 'CI key',
        keyHash: sha256('rai_live_old-secret-aaaa'),
        keyPrefix: 'aaaa',
        keyType: ApiKeyType.SECRET,
        createdBy: 'user-1',
        revokedAt: null,
        deletedAt: null,
        expiresAt: null,
        createdAt: new Date(),
        updatedAt: new Date()
    };

    beforeEach(() => {
        prisma = mock<DatabaseService>();
        redis = mock<RedisService>();
        events = mock<TransactionEventEmitterService>();
        cache = new Map();
        delegate = {
            findFirst: jest.fn().mockResolvedValue(existing),
            create: jest.fn(async ({ data }: { data: object }) => ({ ...existing, id: 'key-new', ...data })),
            update: jest.fn(async ({ data }: { data: object }) => ({ ...existing, ...data }))
        };
        const tenantAware = mock<TenantAwareService>();
        tenantAware.forModel.mockReturnValue(delegate as never);
        tenantAware.getRequiredTenantId.mockReturnValue(tenantId);
        (prisma as unknown as { apiKey: unknown }).apiKey = { findUnique: jest.fn(), update: jest.fn().mockResolvedValue({}) };
        (prisma as unknown as { $transaction: jest.Mock }).$transaction = jest.fn(async (fn: (tx: unknown) => Promise<unknown>) =>
            fn({ apiKey: { create: delegate.create, update: delegate.update } })
        );
        redis.get.mockImplementation(async (key: string) => cache.get(key) as never);
        redis.set.mockImplementation(async (key: string, value: unknown) => {
            cache.set(key, value);
        });
        redis.del.mockImplementation(async (key: string) => cache.delete(key));
        redis.setNx.mockResolvedValue(true);
        const config = { getOrThrow: () => PEPPER } as unknown as ConfigService;

        Object.assign(prisma, { apiKey: { ...(prisma as unknown as { apiKey?: object }).apiKey, count: jest.fn().mockResolvedValue(3) } });
        service = new ApiKeyService(prisma, prisma as never, tenantAware, events, redis, mock<AppLoggerService>(), config as never);
    });

    describe('when a key is created', () => {
        it('then it stores only the SHA-256 of the key and its last four characters, and returns the raw key once', async () => {
            const created = await service.create('user-1', { label: 'CI', keyType: ApiKeyType.PUBLISHABLE });

            expect(created.rawKey).toMatch(/^rai_pub_[A-Za-z0-9_-]{43}$/);
            const { data } = delegate.create.mock.calls[0][0] as { data: { keyHash: string; keyPrefix: string } };
            expect(data.keyHash).toBe(sha256(created.rawKey));
            expect(data.keyPrefix).toBe(created.rawKey.slice(-4));
            expect(created).not.toHaveProperty('keyHash');
            expect(events.emitAfterCommit).toHaveBeenCalledWith('api-key.created', expect.anything());
        });

        it('then a clash on the tenant’s 4-char display suffix is regenerated rather than surfaced', async () => {
            const clash = new Prisma.PrismaClientKnownRequestError('unique', { code: 'P2002', clientVersion: '7' });
            delegate.create.mockRejectedValueOnce(clash);

            await service.create('user-1', { label: 'CI' });

            expect(delegate.create).toHaveBeenCalledTimes(2);
        });
    });

    describe('when a presented key is validated', () => {
        const raw = 'rai_live_old-secret-aaaa';

        it('then it is one indexed lookup by hash, cached for the next request', async () => {
            (prisma.apiKey.findUnique as jest.Mock).mockResolvedValue({
                id: 'key-1',
                tenantId,
                keyType: 'secret',
                expiresAt: null,
                revokedAt: null,
                deletedAt: null
            });

            expect(await service.validateKey(raw)).toEqual({ id: 'key-1', tenantId, keyType: 'secret', allowedOrigins: null });
            expect(await service.validateKey(raw)).toEqual({ id: 'key-1', tenantId, keyType: 'secret', allowedOrigins: null });

            expect(prisma.apiKey.findUnique).toHaveBeenCalledTimes(1);
            expect(prisma.apiKey.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { keyHash: sha256(raw) } }));
            expect([...cache.keys()]).toEqual([`apikey:${sha256(raw)}`]);
        });

        it.each([
            ['unknown', null],
            ['revoked', { id: 'k', tenantId, keyType: 'secret', expiresAt: null, revokedAt: new Date(), deletedAt: new Date() }],
            ['expired', { id: 'k', tenantId, keyType: 'secret', expiresAt: new Date(Date.now() - 1000), revokedAt: null, deletedAt: null }]
        ])('then an %s key is rejected', async (_case, row) => {
            (prisma.apiKey.findUnique as jest.Mock).mockResolvedValue(row);
            expect(await service.validateKey(raw)).toBeNull();
        });

        it('then last_used_at is written at most once a minute per key', async () => {
            (prisma.apiKey.findUnique as jest.Mock).mockResolvedValue({
                id: 'key-1',
                tenantId,
                keyType: 'secret',
                expiresAt: null,
                revokedAt: null,
                deletedAt: null
            });
            redis.setNx.mockResolvedValueOnce(true).mockResolvedValueOnce(false);

            await service.validateKey(raw);
            await service.validateKey(raw);

            expect(prisma.apiKey.update).toHaveBeenCalledTimes(1);
        });

        describe('given a key issued before v5.2, stored as the peppered HMAC', () => {
            const legacyRow = { id: 'key-old', tenantId, keyType: 'secret', expiresAt: null, revokedAt: null, deletedAt: null };
            const byHash =
                (rows: Record<string, object | null>) =>
                async ({ where }: { where: { keyHash: string } }) =>
                    rows[where.keyHash] ?? null;

            it('then it still validates, and its row is moved to the SHA-256 hash before it is cached', async () => {
                (prisma.apiKey.findUnique as jest.Mock).mockImplementation(byHash({ [hmac(raw)]: legacyRow }));

                expect(await service.validateKey(raw)).toEqual({ id: 'key-old', tenantId, keyType: 'secret', allowedOrigins: null });

                expect(prisma.apiKey.update).toHaveBeenCalledWith({ where: { id: 'key-old' }, data: { keyHash: sha256(raw) } });
                expect([...cache.keys()]).toEqual([`apikey:${sha256(raw)}`]);
            });

            it('then a revoked one is rejected and left as it is', async () => {
                const revoked = { ...legacyRow, revokedAt: new Date(), deletedAt: new Date() };
                (prisma.apiKey.findUnique as jest.Mock).mockImplementation(byHash({ [hmac(raw)]: revoked }));

                expect(await service.validateKey(raw)).toBeNull();

                expect(prisma.apiKey.update).not.toHaveBeenCalled();
                expect(cache.size).toBe(0);
            });
        });
    });

    describe('when a key is revoked', () => {
        it('then it stops validating immediately — the cache entry is dropped — and the reason is carried on the event', async () => {
            cache.set(`apikey:${existing.keyHash}`, { id: 'key-1', tenantId, keyType: 'secret', expiresAt: null });

            await service.delete('key-1', 'user-1', 'leaked in a public repo');

            expect(cache.size).toBe(0);
            // The row stays as the key's soft delete (E1 decision D6): revoked, with who and why, never deleted.
            expect(delegate.update).toHaveBeenCalledWith({
                where: { id: 'key-1' },
                data: { revokedAt: expect.any(Date), revokedBy: 'user-1', revocationReason: 'leaked in a public repo' }
            });
            expect(events.emitAfterCommit).toHaveBeenCalledWith(
                'api-key.deleted',
                expect.objectContaining({ payload: expect.objectContaining({ reason: 'leaked in a public repo' }) })
            );
        });
    });

    describe('when a key is rotated', () => {
        it('then the old secret stops working, a new one is returned once and api_key.rotated is emitted', async () => {
            cache.set(`apikey:${existing.keyHash}`, { id: 'key-1' });

            const rotated = await service.rotate('key-1', 'user-1');

            expect(rotated.rawKey).toMatch(/^rai_live_/);
            expect(delegate.update).toHaveBeenCalledWith({
                where: { id: 'key-1' },
                data: { keyHash: sha256(rotated.rawKey), keyPrefix: rotated.rawKey.slice(-4), lastUsedAt: null }
            });
            expect(cache.size).toBe(0);
            expect(events.emitAfterCommit).toHaveBeenCalledWith(
                'api-key.rotated',
                expect.objectContaining({ payload: expect.objectContaining({ oldKeyPrefix: 'aaaa' }) })
            );
        });

        it('then a revoked key cannot be rotated', async () => {
            delegate.findFirst.mockResolvedValue({ ...existing, revokedAt: new Date() });
            const error = await service.rotate('key-1', 'user-1').catch((e: BaseException) => e);
            expect((error as BaseException).getStatus()).toBe(HttpStatus.CONFLICT);
        });

        it('then an unknown key is not found', async () => {
            delegate.findFirst.mockResolvedValue(null);
            const error = await service.rotate('nope', 'user-1').catch((e: BaseException) => e);
            expect((error as BaseException).getStatus()).toBe(HttpStatus.NOT_FOUND);
        });
    });

    describe('v5.3 allowed origins', () => {
        const publishable = { ...existing, keyType: ApiKeyType.PUBLISHABLE, allowedOrigins: null };

        it('then a publishable key takes the list, the change is audited and the cached resolution is dropped', async () => {
            delegate.findFirst.mockResolvedValue(publishable);
            cache.set(`apikey:${existing.keyHash}`, { id: 'key-1' });

            const response = await service.update('key-1', 'user-1', { allowedOrigins: ['https://shop.example.com'] });

            expect(delegate.update).toHaveBeenCalledWith({ where: { id: 'key-1' }, data: { allowedOrigins: ['https://shop.example.com'] } });
            expect(response.allowedOrigins).toEqual(['https://shop.example.com']);
            expect(cache.size).toBe(0);
            expect(events.emitAfterCommit).toHaveBeenCalledWith(
                'api-key.updated',
                expect.objectContaining({
                    payload: expect.objectContaining({ changes: { allowedOrigins: { from: null, to: ['https://shop.example.com'] } } })
                })
            );
        });

        it('then a secret key is refused with 422 origins_not_applicable (v5.7 API §3.1)', async () => {
            const error = await service.update('key-1', 'user-1', { allowedOrigins: ['https://shop.example.com'] }).catch((e: BaseException) => e);

            expect((error as BaseException).getStatus()).toBe(HttpStatus.UNPROCESSABLE_ENTITY);
            expect(delegate.update).not.toHaveBeenCalled();
        });

        it('then a secret key created with origins is refused before anything is stored (v5.7 API §3.1)', async () => {
            const error = await service
                .create('user-1', { label: 'Server', type: ApiKeyType.SECRET, allowedOrigins: ['https://shop.example.com'] })
                .catch((e: BaseException) => e);

            expect((error as BaseException).getStatus()).toBe(HttpStatus.UNPROCESSABLE_ENTITY);
        });

        it('then a rename alone keeps the cached resolution', async () => {
            cache.set(`apikey:${existing.keyHash}`, { id: 'key-1' });

            await service.update('key-1', 'user-1', { label: 'Renamed' });

            expect(cache.size).toBe(1);
        });
    });

    describe('v5.3 sdk.script_loaded', () => {
        const signal = {
            tenantId,
            publishableKeyId: 'key-1',
            origins: ['https://shop.example.com'],
            firstLoadedAt: new Date('2026-12-07T10:00:00Z')
        };

        it('then the first load is kept and the origins seen are replaced', async () => {
            const firstLoadedAt = new Date('2026-12-01T00:00:00Z');
            Object.assign(prisma.apiKey, { findFirst: jest.fn().mockResolvedValue({ id: 'key-1', firstLoadedAt }) });

            expect(await service.recordScriptLoaded(signal)).toBe(true);

            expect(prisma.apiKey.update).toHaveBeenCalledWith({ where: { id: 'key-1' }, data: { firstLoadedAt, origins: signal.origins } });
        });

        it('then an unknown, revoked or secret key changes nothing', async () => {
            Object.assign(prisma.apiKey, { findFirst: jest.fn().mockResolvedValue(null) });

            expect(await service.recordScriptLoaded(signal)).toBe(false);

            expect(prisma.apiKey.update).not.toHaveBeenCalled();
        });
    });
});
