import type { Prisma } from '@prisma-gen/generated/client';

type BillingChange = Pick<Prisma.BillingUpdateManyMutationInput, 'plan' | 'stripeCustomerId' | 'stripeSubscriptionId'>;

/**
 * v5.2 DB Model §3: the tenant row carries the plan (lower-case) and the Stripe references. The billing row keeps its
 * own copy for the billing extension; every write that changes one of them calls this in the same transaction.
 */
export async function mirrorBillingOnTenant(tx: Prisma.TransactionClient, tenantId: string, change: BillingChange): Promise<void> {
    const data: Prisma.TenantUpdateInput = {};
    if (typeof change.plan === 'string') {
        data.plan = change.plan.toLowerCase();
    }
    if (typeof change.stripeCustomerId === 'string' || change.stripeCustomerId === null) {
        data.stripeCustomerId = change.stripeCustomerId;
    }
    if (typeof change.stripeSubscriptionId === 'string' || change.stripeSubscriptionId === null) {
        data.stripeSubscriptionId = change.stripeSubscriptionId;
    }
    if (Object.keys(data).length > 0) {
        await tx.tenant.update({ where: { id: tenantId }, data });
    }
}
