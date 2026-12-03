import { mock, MockProxy } from 'jest-mock-extended';

import { PrivilegedDatabaseService } from '@app/database/privileged-database.service';
import { AppLoggerService } from '@common/logging/app-logger.service';
import { RedisService } from '@common/redis/redis.service';

import { OpenedSession, SessionIndexService } from './session-index.service';

const HASH = 'a'.repeat(64);

describe('SessionIndexService — the dashboard session index (v5.2 DB Model §3, US1.2.4)', () => {
    let redis: MockProxy<RedisService>;
    let session: { findUnique: jest.Mock; create: jest.Mock; findMany: jest.Mock; updateMany: jest.Mock; deleteMany: jest.Mock };
    let service: SessionIndexService;

    const opened = (): OpenedSession => ({
        tokenHash: HASH,
        userId: 'u1',
        tenantId: 't1',
        role: 'operator',
        expiresAt: new Date(Date.now() + 600_000)
    });

    beforeEach(() => {
        redis = mock<RedisService>();
        session = {
            findUnique: jest.fn().mockResolvedValue(null),
            create: jest.fn().mockResolvedValue({}),
            findMany: jest.fn().mockResolvedValue([]),
            updateMany: jest.fn().mockResolvedValue({ count: 0 }),
            deleteMany: jest.fn().mockResolvedValue({ count: 0 })
        };
        service = new SessionIndexService({ session } as unknown as PrivilegedDatabaseService, redis, mock<AppLoggerService>());
    });

    describe('when a token is exchanged', () => {
        it('then its session is recorded and mirrored to Redis under tenant:{tenant}:session:{token_hash}', async () => {
            expect(await service.open(opened())).toBe('live');

            expect(session.create).toHaveBeenCalledWith({ data: expect.objectContaining({ userId: 'u1', tenantId: 't1', tokenHash: HASH }) });
            expect(redis.set).toHaveBeenCalledWith(
                `t1:session:${HASH}`,
                expect.objectContaining({ user_id: 'u1', roles: ['operator'] }),
                expect.objectContaining({ tenantScoped: false })
            );
        });

        it('then a session revoked earlier answers revoked, and nothing is written', async () => {
            session.findUnique.mockResolvedValue({ revokedAt: new Date() });

            expect(await service.open(opened())).toBe('revoked');

            expect(session.create).not.toHaveBeenCalled();
            expect(redis.set).not.toHaveBeenCalled();
        });

        it('then a Redis failure does not stop the session from opening', async () => {
            redis.set.mockRejectedValue(new Error('ECONNREFUSED'));

            expect(await service.open(opened())).toBe('live');
        });
    });

    describe('when a cached exchange asks whether its session is still open', () => {
        it('then the mirror answers', async () => {
            redis.get.mockResolvedValue({ user_id: 'u1' } as never);
            expect(await service.isMirrored('t1', HASH)).toBe(true);
        });

        it('then with Redis down it answers no, so the exchange falls back to the sessions table', async () => {
            redis.get.mockRejectedValue(new Error('ECONNREFUSED'));
            expect(await service.isMirrored('t1', HASH)).toBe(false);
        });
    });

    describe('when a member is removed or disabled', () => {
        it('then every live session of theirs is revoked in the table and dropped from Redis', async () => {
            session.findMany.mockResolvedValue([{ tenantId: 't1', tokenHash: HASH }]);

            expect(await service.revokeUser('u1')).toBe(1);

            expect(session.updateMany).toHaveBeenCalledWith({ where: { userId: 'u1', revokedAt: null }, data: { revokedAt: expect.any(Date) } });
            expect(redis.del).toHaveBeenCalledWith(`t1:session:${HASH}`, false);
        });
    });

    it('purges sessions past their expiry', async () => {
        session.deleteMany.mockResolvedValue({ count: 4 });
        expect(await service.purgeExpired()).toBe(4);
        expect(session.deleteMany).toHaveBeenCalledWith({ where: { expiresAt: { lt: expect.any(Date) } } });
    });
});
