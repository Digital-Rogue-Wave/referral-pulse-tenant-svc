import { BillingPlanEnum, canonicalPlanName, referralArrCapOf } from './billing.enum';

describe('canonicalPlanName', () => {
    it.each([
        ['TRIAL', BillingPlanEnum.TRIAL],
        [' Grow ', BillingPlanEnum.GROW],
        ['sCaLe', BillingPlanEnum.SCALE],
        ['Enterprise', BillingPlanEnum.ENTERPRISE]
    ])('maps %p to the stored plan name', (input, plan) => {
        expect(canonicalPlanName(input)).toBe(plan);
    });

    it.each(['Acme custom', 'free', 'growth', '', null, undefined])('returns null for %p, which is not one of the four v5.3 plans', (input) => {
        expect(canonicalPlanName(input)).toBeNull();
    });
});

describe('referralArrCapOf (v5.3 Product Spec R-ACT-10)', () => {
    it.each([
        ['grow', 5_000_000],
        ['Scale', 10_000_000],
        ['enterprise', null],
        ['trial', null],
        ['Acme custom', null]
    ])('caps %p at %p minor units of referral ARR', (plan, cap) => {
        expect(referralArrCapOf(plan)).toBe(cap);
    });
});
