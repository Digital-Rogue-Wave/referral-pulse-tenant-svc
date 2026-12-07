import { mock } from 'jest-mock-extended';

import { DatabaseService } from '@app/database/database.service';
import { AppLoggerService } from '@common/logging/app-logger.service';
import { PlanState } from '@domains/tenant/tenant.types';

import { planStateAgainstCap, ReferralArrService } from './referral-arr.service';

const TENANT = 't1';
const COMPUTED_AT = new Date('2026-12-07T02:00:00Z');

describe('planStateAgainstCap (v5.3 Product Spec R-ACT-10)', () => {
    it.each([
        ['grow', 4_999_999, PlanState.OK],
        ['grow', 5_000_000, PlanState.CAP_REACHED],
        ['scale', 5_000_000, PlanState.OK],
        ['scale', 10_000_000, PlanState.CAP_REACHED],
        ['enterprise', 900_000_000, PlanState.OK],
        ['trial', 900_000_000, PlanState.OK]
    ])('a %s tenant at %p minor units of referral ARR is %s', (plan, arr, state) => {
        expect(planStateAgainstCap(PlanState.OK, plan, arr)).toBe(state);
    });

    it('lifts cap_reached once the ARR falls below the cap', () => {
        expect(planStateAgainstCap(PlanState.CAP_REACHED, 'grow', 1_000)).toBe(PlanState.OK);
    });

    it('never lifts the trial lock: only a card on file does (R-ACT-09)', () => {
        expect(planStateAgainstCap(PlanState.TRIAL_LOCKED, 'grow', 9_000_000)).toBe(PlanState.TRIAL_LOCKED);
    });
});

describe('ReferralArrService', () => {
    const findUnique = jest.fn();
    const update = jest.fn();
    const service = new ReferralArrService({ tenant: { findUnique, update } } as unknown as DatabaseService, mock<AppLoggerService>());

    beforeEach(() => {
        findUnique.mockReset();
        update.mockReset();
    });

    it('stores the ARR and its computation time, and moves a Grow tenant at the cap to cap_reached', async () => {
        findUnique.mockResolvedValue({ plan: 'grow', planState: PlanState.OK, referralArrComputedAt: null });

        await expect(service.record({ tenantId: TENANT, referralArr12m: 5_000_000, computedAt: COMPUTED_AT })).resolves.toBe('applied');

        expect(update).toHaveBeenCalledWith({
            where: { id: TENANT },
            data: { referralArr12m: BigInt(5_000_000), referralArrComputedAt: COMPUTED_AT, planState: PlanState.CAP_REACHED }
        });
    });

    it('ignores a computation older than or as old as the one stored', async () => {
        findUnique.mockResolvedValue({ plan: 'grow', planState: PlanState.OK, referralArrComputedAt: COMPUTED_AT });

        await expect(service.record({ tenantId: TENANT, referralArr12m: 9_000_000, computedAt: COMPUTED_AT })).resolves.toBe('stale');

        expect(update).not.toHaveBeenCalled();
    });

    it('ignores a tenant it does not know', async () => {
        findUnique.mockResolvedValue(null);

        await expect(service.record({ tenantId: 'gone', referralArr12m: 1, computedAt: COMPUTED_AT })).resolves.toBe('unknown_tenant');

        expect(update).not.toHaveBeenCalled();
    });
});
