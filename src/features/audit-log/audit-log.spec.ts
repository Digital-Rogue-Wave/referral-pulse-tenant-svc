import { mock, MockProxy } from 'jest-mock-extended';
import type { Prisma } from '@prisma-gen/generated/client';

import { AppLoggerService } from '@common/logging/app-logger.service';
import { MetricsService } from '@common/monitoring/metrics.service';
import { TenantContextService } from '@common/tenant-aware/tenant-context.service';
import { BeforeCommitHook, TransactionEventEmitterService } from '@common/events/transaction-event-emitter.service';
import { hashIp } from '@common/helper/keyed-hash';
import { DatabaseService } from '@app/database/database.service';
import { ApiKeyDeletedEvent } from '@domains/api-key';
import { TenantDeletedEvent, TenantUpdatedEvent } from '@domains/tenant/events/tenant.events';
import { TenantSettingUpdatedEvent } from '@domains/tenant-setting';
import { UserLoggedInEvent, UserRoleChangedEvent } from '@domains/user';

import { auditActor, toAuditActor, toAuditEntry } from './audited-actions';
import { EventOutboxWriter } from '@common/events/outbox/event-outbox.writer';
import { AuditLoggedEvent } from '@domains/audit-log';

import { REDACTED, redactSecrets } from './audit-logged';
import { TenantAwareService } from '@common/tenant-aware/tenant-aware.service';

import { AuditLogService } from './audit-log.service';
import { AuditLogWriter } from './audit-log.writer';

const revoked = (userId?: string) =>
    new ApiKeyDeletedEvent(
        'k1',
        't1',
        {
            apiKeyId: 'k1',
            tenantId: 't1',
            keyLabel: 'ci',
            keyPrefix: 'abcd',
            keyType: 'secret',
            deletedBy: 'u1',
            deletedAt: new Date(),
            reason: 'leaked'
        },
        userId
    );

describe('Audited actions', () => {
    it('records a published operator action under its public name, target and reason', () => {
        expect(toAuditEntry(revoked('u1'))).toMatchObject({
            action: 'api_key.revoked',
            targetType: 'api_key',
            targetId: 'k1',
            reason: 'leaked',
            before: null
        });
    });

    it('splits a change set into before and after', () => {
        const entry = toAuditEntry(new TenantUpdatedEvent('t1', 't1', { name: { from: 'Old', to: 'New' } }, 'u1'));
        expect(entry).toMatchObject({ action: 'tenant.updated', targetType: 'tenant', before: { name: 'Old' }, after: { name: 'New' } });
    });

    it('records operator actions that are not published, such as settings changes', () => {
        const event = new TenantSettingUpdatedEvent(
            's1',
            't1',
            { settingId: 's1', tenantId: 't1', changes: { currencyCode: { from: 'EUR', to: 'USD' } }, updatedAt: new Date() },
            'u1'
        );
        expect(toAuditEntry(event)).toMatchObject({ action: 'tenant_setting.updated', targetId: 's1', after: { currencyCode: 'USD' } });
    });

    it('puts the replaced value of a published change in before, and the new one in after (F7)', () => {
        expect(toAuditEntry(new UserRoleChangedEvent('u2', 't1', 'viewer', 'operator', 'u1'))).toMatchObject({
            action: 'user.role_changed',
            targetId: 'u2',
            before: { role: 'viewer' },
            after: { user_id: 'u2', tenant_id: 't1', role: 'operator' }
        });
    });

    it('ignores sign-ins, which are not actions on the tenant', () => {
        expect(toAuditEntry(new UserLoggedInEvent('u1', 't1', 'password', 'owner', 'u1'))).toBeNull();
    });

    it('names the operator, and this service for a change nobody in the dashboard made (v5.2 actor form)', () => {
        expect(auditActor(new UserRoleChangedEvent('u2', 't1', 'viewer', 'operator', 'u1'))).toBe('user:u1');
        expect(auditActor(new UserRoleChangedEvent('u2', 't1', 'viewer', 'operator'))).toBe('service:tenant-svc');
        expect(auditActor(new TenantDeletedEvent('t1', 't1', 'Acme', 'acme'))).toBe('service:tenant-svc');
    });

    it.each([
        ['staff:kratos-ops-1', 'super_admin:kratos-ops-1'],
        ['provider:sumsub', 'service:sumsub'],
        ['service:payout-worker', 'service:payout-worker'],
        ['01USER0000000000000000000U', 'user:01USER0000000000000000000U']
    ])('records %s as %s', (raw, actor) => {
        expect(toAuditActor(raw)).toBe(actor);
    });
});

describe('AuditLogWriter', () => {
    let prisma: MockProxy<DatabaseService>;
    let context: MockProxy<TenantContextService>;
    let txEvents: MockProxy<TransactionEventEmitterService>;
    let writer: AuditLogWriter;
    let createMany: jest.Mock;
    let metrics: MockProxy<MetricsService>;
    let outbox: MockProxy<EventOutboxWriter>;
    const failures = { add: jest.fn() };

    beforeEach(() => {
        createMany = jest.fn().mockResolvedValue({ count: 1 });
        prisma = mock<DatabaseService>();
        Object.assign(prisma, { auditLog: { createMany } });
        context = mock<TenantContextService>();
        context.getIp.mockReturnValue('203.0.113.9');
        context.getRequestId.mockReturnValue('req_01');
        txEvents = mock<TransactionEventEmitterService>();
        metrics = mock<MetricsService>();
        metrics.createCounter.mockReturnValue(failures as never);
        failures.add.mockClear();
        outbox = mock<EventOutboxWriter>();
        writer = new AuditLogWriter(prisma, txEvents, context, mock<AppLoggerService>(), metrics, outbox, {
            getOrThrow: () => 'a'.repeat(64)
        } as never);
    });

    it('writes the row with the transaction client before commit, with a hashed IP and the request id', async () => {
        writer.onModuleInit();
        const hook = txEvents.registerBeforeCommitHook.mock.calls[0]![0] as BeforeCommitHook;
        const txCreateMany = jest.fn().mockResolvedValue({ count: 1 });
        const event = revoked('u1');

        await hook({ auditLog: { createMany: txCreateMany } } as unknown as Prisma.TransactionClient, [{ event: 'api-key.deleted', payload: event }]);
        // No live Keto check stood before it, so nothing is announced.
        expect(outbox.write).not.toHaveBeenCalled();

        const [row] = (txCreateMany.mock.calls[0]![0] as { data: Prisma.AuditLogCreateManyInput[] }).data;
        expect(row).toMatchObject({
            id: event.eventId,
            tenantId: 't1',
            actor: 'user:u1',
            action: 'api_key.revoked',
            requestId: 'req_01',
            ipHash: hashIp('203.0.113.9', event.tenantId!, 'a'.repeat(64))
        });
        // Already recorded in the transaction: the post-commit emission must not write it again.
        await writer.onEmitted(event);
        expect(createMany).not.toHaveBeenCalled();
    });

    it('records an action emitted outside a transaction once, even when it is emitted under two names', async () => {
        const event = revoked('u1');
        await writer.onEmitted(event);
        await writer.onEmitted(event);
        expect(createMany).toHaveBeenCalledTimes(1);
    });

    it('records an event without an operator under the system (US1.9.1 F4)', async () => {
        await writer.onEmitted(revoked());
        expect(createMany).toHaveBeenCalledWith(expect.objectContaining({ data: [expect.objectContaining({ actor: 'service:tenant-svc' })] }));
    });

    it('counts a row it could not write outside a transaction, without failing the action (F8)', async () => {
        createMany.mockRejectedValue(new Error('db down'));

        await expect(writer.onEmitted(revoked('u1'))).resolves.toBeUndefined();

        expect(metrics.createCounter).toHaveBeenCalledWith('audit_log_write_failures_total');
        expect(failures.add).toHaveBeenCalledWith(1, { event: 'api-key.deleted' });
    });

    it('announces audit.logged (§5.12) in the same transaction when the request passed a live Keto check (AC3)', async () => {
        context.getMetadata.mockImplementation(((key: string) => (key === 'liveChecked' ? true : undefined)) as never);
        writer.onModuleInit();
        const hook = txEvents.registerBeforeCommitHook.mock.calls[0]![0] as BeforeCommitHook;
        const tx = { auditLog: { createMany: jest.fn().mockResolvedValue({ count: 1 }) } } as unknown as Prisma.TransactionClient;
        const event = revoked('u1');

        await hook(tx, [{ event: 'api-key.deleted', payload: event }]);

        const [client, announced] = outbox.write.mock.calls[0]!;
        expect(client).toBe(tx);
        expect(announced).toHaveLength(1);
        expect(announced[0]!.event).toBe('audit.logged');
        expect((announced[0]!.payload as AuditLoggedEvent).payload).toMatchObject({
            audit_id: event.eventId,
            actor: 'user:u1',
            action: 'api_key.revoked',
            request_id: 'req_01',
            ip_hash: hashIp('203.0.113.9', event.tenantId!, 'a'.repeat(64))
        });
    });

    it('announces every Super Admin access even without a live check, and never a plain row', async () => {
        const row = (action: string): Prisma.AuditLogCreateManyInput => ({
            id: action,
            tenantId: 't1',
            actor: 'super_admin:s1',
            action,
            occurredAt: new Date()
        });

        await writer.record(prisma, [row('super_admin.read'), row('super_admin.write'), row('tenant.settings_updated')]);

        const announced = outbox.write.mock.calls[0]![1];
        expect(announced.map(({ payload }) => (payload as AuditLoggedEvent).payload.action)).toEqual(['super_admin.read', 'super_admin.write']);
    });

    it('stores before and after redacted of credentials, at any depth (AC2)', async () => {
        await writer.record(prisma, [
            {
                id: 'a1',
                tenantId: 't1',
                actor: 'user:u1',
                action: 'connection.rotated',
                before: { signing_secret: 'whsec_old', nested: { api_key: 'sk_live_x', password: 'p' } },
                after: { signing_secret: 'whsec_new', secret_rotated_at: '2026-12-04T00:00:00.000Z', key_prefix: 'abcd', provider: 'stripe' },
                occurredAt: new Date()
            }
        ]);

        const [stored] = (createMany.mock.calls[0]![0] as { data: Prisma.AuditLogCreateManyInput[] }).data;
        expect(stored!.before).toEqual({ signing_secret: REDACTED, nested: { api_key: REDACTED, password: REDACTED } });
        expect(stored!.after).toEqual({
            signing_secret: REDACTED,
            secret_rotated_at: '2026-12-04T00:00:00.000Z',
            key_prefix: 'abcd',
            provider: 'stripe'
        });
        expect(redactSecrets(null)).toBeNull();
    });
});

describe('AuditLogService', () => {
    const order: string[] = [];
    let writer: MockProxy<AuditLogWriter>;
    let findMany: jest.Mock;
    let service: AuditLogService;

    beforeEach(() => {
        order.length = 0;
        writer = mock<AuditLogWriter>();
        writer.record.mockImplementation(async () => void order.push('record'));
        findMany = jest.fn().mockImplementation(async () => (order.push('read'), []));
        const prisma = mock<DatabaseService>();
        Object.assign(prisma, { auditLog: { findMany } });
        const tenantAware = mock<TenantAwareService>();
        tenantAware.withTenantFilter.mockImplementation(((where: object) => ({ ...where, tenantId: 't1' })) as never);
        service = new AuditLogService(prisma, tenantAware, writer);
    });

    it('records the read as audit_log.read with its filters, before reading the page (v5.3 API §3.17)', async () => {
        await service.list({ action: 'api_key.revoked', from: '2026-12-01T00:00:00.000Z' } as never, { tenantId: 't1', userId: 'u1' } as never);

        expect(order).toEqual(['record', 'read']);
        expect(writer.record.mock.calls[0]![1]).toEqual([
            expect.objectContaining({
                tenantId: 't1',
                actor: 'user:u1',
                action: 'audit_log.read',
                targetType: 'tenant',
                targetId: 't1',
                after: { action: 'api_key.revoked', from: '2026-12-01T00:00:00.000Z' }
            })
        ]);
        expect(findMany.mock.calls[0]![0].where.AND[0]).toMatchObject({
            action: 'api_key.revoked',
            occurredAt: { gte: new Date('2026-12-01T00:00:00.000Z') }
        });
    });

    it('names a Super Admin reader by their identity', async () => {
        await service.list({} as never, { tenantId: 't1', identityId: 'kratos-ops-1', source: 'super_admin' } as never);

        expect(writer.record.mock.calls[0]![1][0]).toMatchObject({ actor: 'super_admin:kratos-ops-1', after: {} });
    });
});
