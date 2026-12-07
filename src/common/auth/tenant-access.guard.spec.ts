import { ExecutionContext, HttpStatus } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { mock } from 'jest-mock-extended';

import type { IAuthenticatedUser } from '@app/types';
import { IS_PUBLIC_KEY } from '@app/types';

import { PaymentStatusEnum } from '@common/enums/billing.enum';
import { BaseException } from '@common/exceptions/base.exceptions';
import { DatabaseService } from '@app/database/database.service';
import { PlanState, TenantStatus } from '@domains/tenant/tenant.types';

import { ALLOW_LOCKED_TENANT_KEY } from './require-permission.decorator';
import { ALLOW_CLOSING_TENANT_KEY, ALLOW_TRIAL_LOCKED_KEY, ALLOW_UNPAID_TENANT_KEY, TenantAccessGuard } from './tenant-access.guard';
import { TenantStateCache } from './tenant-state.cache';
import { AppLoggerService } from '@common/logging/app-logger.service';
import { RedisService } from '@common/redis/redis.service';

const member: IAuthenticatedUser = { userId: 'user-1', tenantId: 'tenant-1', source: 'dashboard' };

describe('TenantAccessGuard — tenant access tiers', () => {
    const run = async (opts: {
        tenant?: Partial<{ status: string; paymentStatus: string; deletedAt: Date | null; planState: string }> | null;
        method?: string;
        metadata?: Record<string, unknown>;
        user?: IAuthenticatedUser;
    }): Promise<boolean | BaseException> => {
        const prisma = mock<DatabaseService>();
        const defaults = {
            status: TenantStatus.ACTIVE,
            paymentStatus: PaymentStatusEnum.ACTIVE,
            deletedAt: null,
            lockedAt: null,
            lockUntil: null,
            planState: PlanState.OK
        };
        const row = opts.tenant === null ? null : { ...defaults, ...opts.tenant };
        const findUnique = jest.fn().mockResolvedValue(row);
        (prisma as unknown as { tenant: unknown }).tenant = { findUnique };
        const reflector = { getAllAndOverride: (key: string) => opts.metadata?.[key] } as unknown as Reflector;
        const context = {
            getHandler: () => undefined,
            getClass: () => undefined,
            switchToHttp: () => ({ getRequest: () => ({ user: opts.user ?? member, method: opts.method ?? 'GET' }) })
        } as unknown as ExecutionContext;
        return new TenantAccessGuard(reflector, new TenantStateCache(prisma, mock<RedisService>(), mock<AppLoggerService>()))
            .canActivate(context)
            .catch((error: BaseException) => error);
    };

    const expectRefused = (result: boolean | BaseException, status: HttpStatus, code: string): void => {
        expect(result).toBeInstanceOf(BaseException);
        expect((result as BaseException).getStatus()).toBe(status);
        expect((result as BaseException).getCode()).toBe(code);
    };

    it('reads the tenant from the verified principal — so the tiers apply at guard time', async () => {
        expect(await run({})).toBe(true);
    });

    it('does not tier public routes, service calls or principals without a tenant', async () => {
        expect(await run({ tenant: { status: TenantStatus.SUSPENDED }, metadata: { [IS_PUBLIC_KEY]: true } })).toBe(true);
        expect(await run({ tenant: { status: TenantStatus.SUSPENDED }, user: { ...member, isServiceToken: true } })).toBe(true);
        expect(await run({ tenant: { status: TenantStatus.SUSPENDED }, user: { ...member, tenantId: '' } })).toBe(true);
    });

    describe('a trial that ended without a card (v5.3 R-ACT-09)', () => {
        const locked = { planState: PlanState.TRIAL_LOCKED };

        it('answers 402 trial_expired on every tenant route, reads and writes alike', async () => {
            expectRefused(await run({ tenant: locked }), HttpStatus.PAYMENT_REQUIRED, 'trial_expired');
            expectRefused(await run({ tenant: locked, method: 'POST' }), HttpStatus.PAYMENT_REQUIRED, 'trial_expired');
        });

        it('still lets the tenant reach billing, GET /v1/users/me and GET /v1/tenant', async () => {
            expect(await run({ tenant: locked, metadata: { [ALLOW_UNPAID_TENANT_KEY]: true } })).toBe(true);
            expect(await run({ tenant: locked, metadata: { [ALLOW_TRIAL_LOCKED_KEY]: true } })).toBe(true);
        });

        it('never locks a Super Admin', async () => {
            expect(await run({ tenant: locked, user: { ...member, source: 'super_admin' } })).toBe(true);
        });

        it('does not lock a tenant at its cap: only new campaigns and referrals stop, elsewhere', async () => {
            expect(await run({ tenant: { planState: PlanState.CAP_REACHED }, method: 'POST' })).toBe(true);
        });
    });

    it('refuses a deleted tenant as not found', async () => {
        expectRefused(await run({ tenant: { deletedAt: new Date() } }), HttpStatus.NOT_FOUND, 'tenant_not_found');
        expectRefused(await run({ tenant: null }), HttpStatus.NOT_FOUND, 'tenant_not_found');
    });

    it('refuses everything for a suspended tenant', async () => {
        expectRefused(
            await run({ tenant: { status: TenantStatus.SUSPENDED }, metadata: { [ALLOW_LOCKED_TENANT_KEY]: true } }),
            HttpStatus.FORBIDDEN,
            'tenant_suspended'
        );
    });

    describe('given a self-locked tenant', () => {
        it('then ordinary routes are refused', async () => {
            expectRefused(await run({ tenant: { status: TenantStatus.LOCKED } }), HttpStatus.FORBIDDEN, 'tenant_locked');
        });

        it('then the unlock route (@AllowLockedTenant) is reachable', async () => {
            expect(await run({ tenant: { status: TenantStatus.LOCKED }, method: 'PUT', metadata: { [ALLOW_LOCKED_TENANT_KEY]: true } })).toBe(true);
        });
    });

    describe('given a closing tenant in its export window (v5.3 R-ACT-12)', () => {
        const closing = { status: TenantStatus.CLOSING };

        it('then reads (and exports) pass, and every write is refused with 403 tenant_closing', async () => {
            expect(await run({ tenant: closing })).toBe(true);
            expectRefused(await run({ tenant: closing, method: 'POST' }), HttpStatus.FORBIDDEN, 'tenant_closing');
            expectRefused(await run({ tenant: closing, method: 'PATCH' }), HttpStatus.FORBIDDEN, 'tenant_closing');
        });

        it('then cancelling the closure (@AllowClosingTenant) is reachable', async () => {
            expect(await run({ tenant: closing, method: 'POST', metadata: { [ALLOW_CLOSING_TENANT_KEY]: true } })).toBe(true);
        });
    });

    describe('given a tenant locked for non-payment', () => {
        it('then every method is refused with 402', async () => {
            expectRefused(await run({ tenant: { paymentStatus: PaymentStatusEnum.LOCKED } }), HttpStatus.PAYMENT_REQUIRED, 'payment_required');
        });

        it('then billing routes (@AllowUnpaidTenant) stay open so the tenant can pay', async () => {
            expect(
                await run({ tenant: { paymentStatus: PaymentStatusEnum.LOCKED }, method: 'POST', metadata: { [ALLOW_UNPAID_TENANT_KEY]: true } })
            ).toBe(true);
        });
    });

    describe('given a tenant restricted for non-payment', () => {
        it.each(['GET', 'HEAD', 'OPTIONS'])('then %s is allowed (read-only tier)', async (method) => {
            expect(await run({ tenant: { paymentStatus: PaymentStatusEnum.RESTRICTED }, method })).toBe(true);
        });

        it.each(['POST', 'PUT', 'PATCH', 'DELETE'])('then %s is refused with 402', async (method) => {
            expectRefused(
                await run({ tenant: { paymentStatus: PaymentStatusEnum.RESTRICTED }, method }),
                HttpStatus.PAYMENT_REQUIRED,
                'payment_required'
            );
        });
    });

    it('lets a past-due tenant work normally — the dashboard warns, access is unchanged', async () => {
        expect(await run({ tenant: { paymentStatus: PaymentStatusEnum.PAST_DUE }, method: 'POST' })).toBe(true);
    });

    describe('tenant state cache', () => {
        it('serves the cached state without reading the database, and drops it when the state changes', async () => {
            const prisma = mock<DatabaseService>();
            const findUnique = jest.fn();
            (prisma as unknown as { tenant: unknown }).tenant = { findUnique };
            const redis = mock<RedisService>();
            redis.get.mockResolvedValue({ status: 'active', paymentStatus: 'active', deletedAt: null, lockedAt: null, lockUntil: null } as never);
            const cache = new TenantStateCache(prisma, redis, mock<AppLoggerService>());

            await expect(cache.get('tenant-1')).resolves.toMatchObject({ status: 'active' });
            expect(findUnique).not.toHaveBeenCalled();

            await cache.evict({ tenantId: 'tenant-1' } as never);
            expect(redis.del).toHaveBeenCalledWith('tenant-1:access', false);
        });

        it('falls back to the database when Redis fails, never to an open door', async () => {
            const prisma = mock<DatabaseService>();
            (prisma as unknown as { tenant: unknown }).tenant = {
                findUnique: jest
                    .fn()
                    .mockResolvedValue({ status: 'suspended', paymentStatus: 'active', deletedAt: null, lockedAt: null, lockUntil: null })
            };
            const redis = mock<RedisService>();
            redis.get.mockRejectedValue(new Error('redis down'));
            redis.set.mockRejectedValue(new Error('redis down'));

            await expect(new TenantStateCache(prisma, redis, mock<AppLoggerService>()).get('tenant-1')).resolves.toMatchObject({
                status: 'suspended'
            });
        });
    });
});
