import { mock, MockProxy } from 'jest-mock-extended';

import { DatabaseService } from '@app/database/database.service';
import { AppLoggerService } from '@common/logging/app-logger.service';

import { PlanStateService } from './plan-state.service';
import { ReferralArrService } from './referral-arr.service';

const TENANT = 't1';
const COMPUTED_AT = new Date('2026-12-07T02:00:00Z');

describe('ReferralArrService (v5.3 Product Spec R-ACT-10)', () => {
    const findUnique = jest.fn();
    const tx = { tenant: { findUnique } };
    let planState: MockProxy<PlanStateService>;
    let service: ReferralArrService;

    beforeEach(() => {
        findUnique.mockReset();
        planState = mock<PlanStateService>();
        const prisma = { $transaction: jest.fn((fn: (client: unknown) => Promise<unknown>) => fn(tx)) };
        service = new ReferralArrService(prisma as unknown as DatabaseService, mock<AppLoggerService>(), planState);
    });

    it('stores the ARR and its computation time through the plan state, in one transaction', async () => {
        findUnique.mockResolvedValue({ referralArrComputedAt: null });

        await expect(service.record({ tenantId: TENANT, referralArr12m: 5_000_000, computedAt: COMPUTED_AT })).resolves.toBe('applied');

        expect(planState.apply).toHaveBeenCalledWith(tx, TENANT, { referralArr12m: 5_000_000, referralArrComputedAt: COMPUTED_AT });
    });

    it('ignores a computation older than or as old as the one stored', async () => {
        findUnique.mockResolvedValue({ referralArrComputedAt: COMPUTED_AT });

        await expect(service.record({ tenantId: TENANT, referralArr12m: 9_000_000, computedAt: COMPUTED_AT })).resolves.toBe('stale');

        expect(planState.apply).not.toHaveBeenCalled();
    });

    it('ignores a tenant it does not know', async () => {
        findUnique.mockResolvedValue(null);

        await expect(service.record({ tenantId: 'gone', referralArr12m: 1, computedAt: COMPUTED_AT })).resolves.toBe('unknown_tenant');

        expect(planState.apply).not.toHaveBeenCalled();
    });
});
