import type { Prisma } from '@prisma-gen/generated/client';

import type { TenantPlanChange } from './plan-state.service';

type BillingChange = Pick<Prisma.BillingUpdateManyMutationInput, 'plan' | 'stripeCustomerId' | 'stripeSubscriptionId'>;

/**
 * v5.2 DB Model §3: the tenant row carries the plan (lower-case) and the Stripe references. The billing row keeps its
 * own copy for the billing extension; every write that changes one of them applies this to the tenant through
 * PlanStateService, in the same transaction, so a plan change also moves the plan state (v5.3 R-ACT-10).
 */
export function tenantMirrorOf(change: BillingChange): TenantPlanChange {
    const mirror: TenantPlanChange = {};
    if (typeof change.plan === 'string') {
        mirror.plan = change.plan.toLowerCase();
    }
    if (typeof change.stripeCustomerId === 'string' || change.stripeCustomerId === null) {
        mirror.stripeCustomerId = change.stripeCustomerId;
    }
    if (typeof change.stripeSubscriptionId === 'string' || change.stripeSubscriptionId === null) {
        mirror.stripeSubscriptionId = change.stripeSubscriptionId;
    }
    return mirror;
}
