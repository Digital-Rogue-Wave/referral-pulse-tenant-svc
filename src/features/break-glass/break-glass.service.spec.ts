import { HttpStatus } from '@nestjs/common';
import { mock, MockProxy } from 'jest-mock-extended';

import type { BullJobsService } from '@common/bulljobs';
import type { BaseException } from '@common/exceptions/base.exceptions';
import type { AppLoggerService } from '@common/logging/app-logger.service';
import type { RedisService } from '@common/redis/redis.service';
import type { DatabaseService } from '@app/database/database.service';

import {
    BREAK_GLASS_PERMISSIONS,
    BREAK_GLASS_QUEUE,
    BREAK_GLASS_REQUEST_TTL_SECONDS,
    BREAK_GLASS_TTL_SECONDS,
    BreakGlassService
} from './break-glass.service';

const STAFF = 'kratos-staff-1';
const TENANT = '01TENANT0000000000000000T1';

/** Product Spec R-ACT-02 (E1 D17): a Super Admin's access to tenant data is break-glass, time-boxed and audit-logged. */
describe('Break-glass access', () => {
    let redis: MockProxy<RedisService>;
    let bullJobs: MockProxy<BullJobsService>;
    let findTenant: jest.Mock;
    let audit: jest.Mock;
    let service: BreakGlassService;

    beforeEach(() => {
        redis = mock<RedisService>();
        redis.get.mockResolvedValue(undefined);
        bullJobs = mock<BullJobsService>();
        findTenant = jest.fn().mockResolvedValue({ id: TENANT });
        audit = jest.fn().mockResolvedValue(undefined);
        const prisma = { tenant: { findFirst: findTenant }, auditLog: { create: audit } } as unknown as DatabaseService;
        // The writer stores each row; its redaction and announcement are AuditLogWriter's own tests.
        const auditLog = { record: async (_client: unknown, rows: unknown[]) => rows.forEach((data) => audit({ data })) };
        service = new BreakGlassService(prisma as never, redis, bullJobs, mock<AppLoggerService>(), auditLog as never);
    });

    const REASON = 'incident INC-42: payouts stuck';
    const APPROVER = 'kratos-staff-2';
    const pending = (overrides: Record<string, unknown> = {}) => ({
        requestId: '01REQUEST00000000000000001',
        requesterIdentityId: STAFF,
        tenantId: TENANT,
        reason: REASON,
        requestedAt: new Date().toISOString(),
        lapsesAt: new Date(Date.now() + 60_000).toISOString(),
        ...overrides
    });

    describe('given a Super Admin asks for access with a reason (v5.2 Architecture §2.1)', () => {
        it('then a request waits four hours for a second admin, opens nothing, and is audited with the reason', async () => {
            const request = await service.request(STAFF, { tenantId: TENANT, reason: REASON });

            expect(request.status).toBe('pending');
            expect(new Date(request.lapsesAt).getTime() - new Date(request.requestedAt).getTime()).toBe(BREAK_GLASS_REQUEST_TTL_SECONDS * 1000);
            expect(redis.set).toHaveBeenCalledWith(
                `break-glass-request:${request.requestId}`,
                expect.objectContaining({ requesterIdentityId: STAFF, tenantId: TENANT, reason: REASON }),
                { tenantScoped: false, ttl: 4 * 3600 }
            );
            expect(redis.set).not.toHaveBeenCalledWith(`${TENANT}:break-glass:${STAFF}`, expect.anything(), expect.anything());
            expect(bullJobs.addDelayedJob).not.toHaveBeenCalled();
            expect(audit).toHaveBeenCalledWith({
                data: expect.objectContaining({ tenantId: TENANT, actor: `super_admin:${STAFF}`, action: 'break_glass.requested', reason: REASON })
            });
        });

        it('then an unknown or deleted tenant is a 404, and nothing is asked', async () => {
            findTenant.mockResolvedValue(null);

            const error = await service.request(STAFF, { tenantId: TENANT, reason: 'incident INC-42' }).catch((e: BaseException) => e);

            expect((error as BaseException).getStatus()).toBe(HttpStatus.NOT_FOUND);
            expect(redis.set).not.toHaveBeenCalled();
        });

        it('then asking while a window on the same tenant is open is a 409', async () => {
            redis.get.mockResolvedValue({
                grantId: 'g0',
                staffIdentityId: STAFF,
                tenantId: TENANT,
                reason: 'x',
                openedAt: '',
                expiresAt: new Date(Date.now() + 60_000).toISOString()
            });

            const error = await service.request(STAFF, { tenantId: TENANT, reason: 'incident INC-42' }).catch((e: BaseException) => e);

            expect((error as BaseException).getStatus()).toBe(HttpStatus.CONFLICT);
        });
    });

    describe('given a second Super Admin approves the request', () => {
        it('then the requester gets one hour, scheduled to close, audited as break_glass.granted by the approver', async () => {
            redis.get.mockImplementation(async (key: string) => (key.startsWith('break-glass-request:') ? pending() : undefined) as never);
            redis.del.mockResolvedValue(true);

            const window = await service.approve(APPROVER, '01REQUEST00000000000000001');

            expect([window.requestedBy, window.approvedBy]).toEqual([`super_admin:${STAFF}`, `super_admin:${APPROVER}`]);
            expect(new Date(window.expiresAt).getTime() - new Date(window.openedAt).getTime()).toBe(BREAK_GLASS_TTL_SECONDS * 1000);
            expect(BREAK_GLASS_TTL_SECONDS).toBe(3600);
            expect(redis.del).toHaveBeenCalledWith('break-glass-request:01REQUEST00000000000000001', false);
            expect(redis.set).toHaveBeenCalledWith(
                `${TENANT}:break-glass:${STAFF}`,
                expect.objectContaining({ staffIdentityId: STAFF, tenantId: TENANT, reason: REASON }),
                { tenantScoped: false, ttl: 3600 }
            );
            expect(bullJobs.addDelayedJob).toHaveBeenCalledWith(
                BREAK_GLASS_QUEUE,
                'expire',
                expect.objectContaining({ tenantId: TENANT, staffIdentityId: STAFF }),
                3_600_000,
                expect.objectContaining({ jobId: expect.stringMatching(/^break-glass-/) })
            );
            expect(audit).toHaveBeenCalledWith({
                data: expect.objectContaining({
                    tenantId: TENANT,
                    actor: `super_admin:${APPROVER}`,
                    action: 'break_glass.granted',
                    reason: REASON,
                    after: expect.objectContaining({ requested_by: `super_admin:${STAFF}`, request_id: '01REQUEST00000000000000001' })
                })
            });
        });

        it('then the requester approving their own request is refused (403), and nothing opens', async () => {
            redis.get.mockResolvedValue(pending() as never);

            const error = await service.approve(STAFF, '01REQUEST00000000000000001').catch((e: BaseException) => e);

            expect((error as BaseException).getStatus()).toBe(HttpStatus.FORBIDDEN);
            expect(redis.set).not.toHaveBeenCalled();
        });

        it('then an unknown, lapsed or already-approved request is a 404', async () => {
            redis.get.mockResolvedValueOnce(undefined as never);
            await expect(service.approve(APPROVER, 'r-x')).rejects.toMatchObject({ status: HttpStatus.NOT_FOUND });

            redis.get.mockResolvedValueOnce(pending({ lapsesAt: new Date(Date.now() - 1).toISOString() }) as never);
            await expect(service.approve(APPROVER, 'r-x')).rejects.toMatchObject({ status: HttpStatus.NOT_FOUND });

            // A concurrent approval consumed it first.
            redis.get.mockImplementation(async (key: string) => (key.startsWith('break-glass-request:') ? pending() : undefined) as never);
            redis.del.mockResolvedValue(false);
            await expect(service.approve(APPROVER, 'r-x')).rejects.toMatchObject({ status: HttpStatus.NOT_FOUND });
            expect(redis.set).not.toHaveBeenCalled();
        });
    });

    describe('given a request made inside the window', () => {
        it('then it is audited with the method, the path and the window reason', async () => {
            const grant = {
                grantId: 'g1',
                staffIdentityId: STAFF,
                tenantId: TENANT,
                reason: 'incident INC-42',
                openedAt: '',
                expiresAt: '2026-11-16T12:00:00.000Z'
            };

            await service.recordRead(grant, { method: 'GET', uri: '/api/v1/rewards' });

            expect(audit).toHaveBeenCalledWith({
                data: expect.objectContaining({
                    action: 'break_glass.read',
                    actor: `super_admin:${STAFF}`,
                    reason: 'incident INC-42',
                    after: expect.objectContaining({ method: 'GET', uri: '/api/v1/rewards', grant_id: 'g1' })
                })
            });
        });
    });

    describe('given the hour is up', () => {
        it('then a window whose expiry is past is no longer active', async () => {
            redis.get.mockResolvedValue({
                grantId: 'g1',
                staffIdentityId: STAFF,
                tenantId: TENANT,
                reason: 'x',
                openedAt: '',
                expiresAt: new Date(Date.now() - 1).toISOString()
            });

            await expect(service.activeGrant(STAFF, TENANT)).resolves.toBeNull();
        });

        it('then the expiry job drops the window and records its end', async () => {
            redis.get.mockResolvedValue({ grantId: 'g1' });

            await service.expire({ tenantId: TENANT, grantId: 'g1', staffIdentityId: STAFF });

            expect(redis.del).toHaveBeenCalledWith(`${TENANT}:break-glass:${STAFF}`, false);
            expect(audit).toHaveBeenCalledWith({
                data: expect.objectContaining({ action: 'break_glass.expired', tenantId: TENANT, targetId: STAFF })
            });
        });

        it('then a newer window on the same tenant is not dropped by an older job', async () => {
            redis.get.mockResolvedValue({ grantId: 'g2' });

            await service.expire({ tenantId: TENANT, grantId: 'g1', staffIdentityId: STAFF });

            expect(redis.del).not.toHaveBeenCalled();
        });
    });

    it('lets a break-glass token read, and nothing else', () => {
        expect(BREAK_GLASS_PERMISSIONS).toContain('rewards:read');
        expect(BREAK_GLASS_PERMISSIONS.every((permission) => permission.endsWith(':read'))).toBe(true);
    });
});
