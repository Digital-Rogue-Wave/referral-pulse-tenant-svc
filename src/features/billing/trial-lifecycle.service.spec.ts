import { mock, MockProxy } from 'jest-mock-extended';

import { DatabaseService } from '@app/database/database.service';
import { TransactionEventEmitterService } from '@common/events/transaction-event-emitter.service';
import { AppLoggerService } from '@common/logging/app-logger.service';
import { RedisService } from '@common/redis/redis.service';

import { PlanStateService } from './plan-state.service';
import { TrialLifecycleService } from './trial-lifecycle.service';

const NOW = new Date('2026-09-22T09:00:00Z');
const inDays = (days: number) => new Date(NOW.getTime() + days * 86_400_000);

describe('TrialLifecycleService', () => {
    let prisma: {
        tenant: { findMany: jest.Mock; update: jest.Mock; findUnique: jest.Mock };
        plan: { findFirst: jest.Mock };
        billing: { findUnique: jest.Mock; create: jest.Mock; update: jest.Mock };
        $transaction: jest.Mock;
    };
    let redis: MockProxy<RedisService>;
    let events: MockProxy<TransactionEventEmitterService>;
    let service: TrialLifecycleService;

    const emitted = () => events.emitAfterCommit.mock.calls.map(([name]) => name);

    beforeEach(() => {
        prisma = {
            tenant: {
                findMany: jest.fn(),
                update: jest.fn(),
                findUnique: jest.fn().mockResolvedValue({ plan: 'grow', planState: 'ok', referralArr12m: null })
            },
            plan: { findFirst: jest.fn().mockResolvedValue(null) },
            billing: {
                findUnique: jest.fn().mockResolvedValue({ id: 'b1', tenantId: 't1', plan: 'grow', status: 'none', stripeCustomerId: 'cus_1' }),
                create: jest.fn(),
                update: jest.fn()
            },
            $transaction: jest.fn((fn: (tx: unknown) => Promise<unknown>) => fn(prisma))
        };
        redis = mock<RedisService>();
        redis.setNx.mockResolvedValue(true);
        events = mock<TransactionEventEmitterService>();
        service = new TrialLifecycleService(prisma as never, mock<AppLoggerService>(), redis, events, new PlanStateService(events));
    });

    it('reminds 3 days and 1 day before the trial ends, once each', async () => {
        prisma.tenant.findMany.mockResolvedValue([
            { id: 't3', trialEndsAt: inDays(2.5) },
            { id: 't1', trialEndsAt: inDays(0.5) },
            { id: 't7', trialEndsAt: inDays(6.5) }
        ]);

        await service.runDailyLifecycle(NOW);

        expect(emitted()).toEqual(['trial.reminder', 'trial.reminder']);
        // The once-only marker lives under the tenant (US1.3.7 AC3).
        expect(redis.setNx.mock.calls.map(([key]) => key.split(':').slice(0, 2).join(':'))).toEqual(['t3:dedup', 't1:dedup']);
        redis.setNx.mockResolvedValue(false);
        events.emitAfterCommit.mockClear();
        await service.runDailyLifecycle(NOW);
        expect(events.emitAfterCommit).not.toHaveBeenCalled();
    });

    it('drops an expired trial to the trial plan, marks it trial_locked and announces both in one transaction (v5.3 R-ACT-09)', async () => {
        prisma.tenant.findMany.mockResolvedValue([{ id: 't1', trialEndsAt: inDays(-1) }]);

        await service.runDailyLifecycle(NOW);

        expect(prisma.billing.update.mock.calls[0]![0].data).toMatchObject({ plan: 'trial', status: 'none', stripeSubscriptionId: null });
        expect(prisma.tenant.update).toHaveBeenCalledWith({
            where: { id: 't1' },
            data: { plan: 'trial', stripeSubscriptionId: null, planState: 'trial_locked', trialLockedAt: expect.any(Date) }
        });
        expect(emitted()).toEqual(['subscription.changed', 'tenant.plan_state_changed', 'trial.expired']);
        expect(events.emitAfterCommit.mock.calls[1]![1]).toMatchObject({
            plan: 'trial',
            planState: 'trial_locked',
            previousState: 'ok',
            reason: 'trial_expired'
        });
    });

    it('sweeps only active tenants whose trial is not already locked (v5.3: trial_ends_at stays set)', async () => {
        prisma.tenant.findMany.mockResolvedValue([]);

        await service.runDailyLifecycle(NOW);

        expect(prisma.tenant.findMany).toHaveBeenCalledWith({
            where: { status: 'active', planState: { not: 'trial_locked' }, deletedAt: null }
        });
    });

    it('leaves a tenant alone when it already pays or is invoiced manually', async () => {
        prisma.tenant.findMany.mockResolvedValue([{ id: 't1', trialEndsAt: inDays(-1) }]);

        prisma.billing.findUnique.mockResolvedValue({ id: 'b1', tenantId: 't1', plan: 'grow', status: 'past_due' });
        await service.runDailyLifecycle(NOW);
        prisma.plan.findFirst.mockResolvedValue({ id: 'manual' });
        await service.runDailyLifecycle(NOW);

        expect(prisma.tenant.update).not.toHaveBeenCalled();
        expect(events.emitAfterCommit).not.toHaveBeenCalled();
    });

    it('creates the billing record when missing, and locks the trial without re-announcing its expiry', async () => {
        prisma.tenant.findMany.mockResolvedValue([{ id: 't1', trialEndsAt: inDays(-1) }]);
        prisma.billing.findUnique.mockResolvedValue(null);
        prisma.billing.create.mockResolvedValue({ id: 'b1', tenantId: 't1', plan: 'trial', status: 'none' });
        redis.setNx.mockResolvedValue(false);

        await service.runDailyLifecycle(NOW);

        expect(prisma.billing.create).toHaveBeenCalled();
        expect(prisma.tenant.update).toHaveBeenCalledWith({
            where: { id: 't1' },
            data: { planState: 'trial_locked', trialLockedAt: expect.any(Date) }
        });
        expect(emitted()).toEqual(['tenant.plan_state_changed']);
    });
});
