/**
 * v5.3 DB Model §3 `tenants.plan`: `trial` at signup, then the plan chosen in the Stripe-hosted portal. The same
 * lower-case values are held on `billings.plan` and `plans.name` (migration `v53_plans_capped_by_referral_arr`), which
 * supersedes NOTE.md decision T-3's title-case names. There is no free plan.
 */
export enum BillingPlanEnum {
    TRIAL = 'trial',
    GROW = 'grow',
    SCALE = 'scale',
    ENTERPRISE = 'enterprise'
}

/** The currency the plan caps are expressed in (v5.3 API `GET /v1/billing/plan` `cap.currency`; prices are placeholders). */
export const PLAN_CAP_CURRENCY = 'EUR';

/**
 * v5.3 Product Spec R-ACT-10: each plan is capped by the tenant's trailing-12-month referral ARR, in minor units —
 * Grow ≤ €50K, Scale ≤ €100K, Enterprise unlimited — and nothing is counted. The trial has no ARR cap (its limit is one
 * campaign, enforced by campaign-service). Null means no cap; a name outside the catalogue (a tenant's own
 * manual-invoicing plan) is uncapped too.
 */
const REFERRAL_ARR_CAP: Readonly<Record<BillingPlanEnum, number | null>> = {
    [BillingPlanEnum.TRIAL]: null,
    [BillingPlanEnum.GROW]: 5_000_000,
    [BillingPlanEnum.SCALE]: 10_000_000,
    [BillingPlanEnum.ENTERPRISE]: null
};

export function referralArrCapOf(plan: string | null | undefined): number | null {
    const canonical = canonicalPlanName(plan);
    return canonical ? REFERRAL_ARR_CAP[canonical] : null;
}

const PLAN_BY_LOWER_NAME = new Map<string, BillingPlanEnum>(Object.values(BillingPlanEnum).map((plan) => [plan.toLowerCase(), plan]));

/**
 * The canonical plan for a name written in any casing (`GROW`, `grow`, ` Grow `), or null for a name that is
 * not one of the four (a custom plan). Anything that reads a plan name from outside this service (a Stripe
 * product name) goes through here, so the stored names stay `BillingPlanEnum` values whatever the source's
 * casing. Renaming a plan then means changing `BillingPlanEnum` (plus a data migration), nothing else.
 */
export function canonicalPlanName(name: string | null | undefined): BillingPlanEnum | null {
    return name ? (PLAN_BY_LOWER_NAME.get(name.trim().toLowerCase()) ?? null) : null;
}

/**
 * Subscription state, mirroring Stripe's subscription statuses (`incomplete_expired` is recorded as
 * `canceled`). `none` means the tenant never subscribed.
 */
export enum SubscriptionStatusEnum {
    NONE = 'none',
    TRIALING = 'trialing',
    ACTIVE = 'active',
    PAST_DUE = 'past_due',
    UNPAID = 'unpaid',
    INCOMPLETE = 'incomplete',
    PAUSED = 'paused',
    CANCELED = 'canceled'
}

/** A subscription the tenant still holds: its plan applies, and payment problems go through dunning. */
export const LIVE_SUBSCRIPTION_STATUSES: readonly string[] = [
    SubscriptionStatusEnum.TRIALING,
    SubscriptionStatusEnum.ACTIVE,
    SubscriptionStatusEnum.PAST_DUE,
    SubscriptionStatusEnum.UNPAID
];

export enum PaymentStatusEnum {
    ACTIVE = 'active',
    PAST_DUE = 'past_due',
    RESTRICTED = 'restricted',
    LOCKED = 'locked'
}
