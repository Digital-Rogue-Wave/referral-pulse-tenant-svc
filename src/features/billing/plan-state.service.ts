import { Injectable } from '@nestjs/common';

import type { Prisma } from '@prisma-gen/generated/client';
import { PLAN_CAP_CURRENCY, referralArrCapOf } from '@common/enums/billing.enum';
import { TransactionEventEmitterService } from '@common/events/transaction-event-emitter.service';
import { TenantEvents, TenantPlanStateChangedEvent } from '@domains/tenant/events/tenant.events';
import { PlanState, PlanStateChangeReason } from '@domains/tenant/tenant.types';

/** What may move a tenant's plan or plan state, with the tenant columns written alongside. */
export interface TenantPlanChange {
    plan?: string;
    stripeCustomerId?: string | null;
    stripeSubscriptionId?: string | null;
    /** A card is on file from now on (Stripe Billing webhook): it lifts the trial lock (R-ACT-09). */
    cardOnFileAt?: Date;
    /** Minor units of EUR (v5.5 Event Model), the currency of the plan caps. */
    referralArr12m?: number;
    referralArrComputedAt?: Date;
    /** The trial ended with no card and no paid plan (the trial sweep decides). */
    trialExpired?: true;
}

/**
 * The one place `tenants.plan_state` is computed and written (v5.3 DB Model §3, Product Spec R-ACT-09/10). Its inputs
 * are the trial sweep, the Stripe Billing webhooks (card on file, plan) and `analytics.referral_arr_computed`; every
 * change of plan or plan state is announced as `tenant.plan_state_changed` through the outbox, in the caller's
 * transaction.
 */
@Injectable()
export class PlanStateService {
    constructor(private readonly txEventEmitter: TransactionEventEmitterService) {}

    async apply(tx: Prisma.TransactionClient, tenantId: string, change: TenantPlanChange): Promise<void> {
        const tenant = await tx.tenant.findUnique({
            where: { id: tenantId },
            select: { plan: true, planState: true, trialLockedAt: true, referralArr12m: true }
        });
        if (!tenant) {
            return;
        }
        const { trialExpired, referralArr12m: newArr, ...columns } = change;
        const plan = change.plan ?? tenant.plan;
        const referralArr12m = newArr ?? (tenant.referralArr12m === null ? null : Number(tenant.referralArr12m));
        const previous = tenant.planState as PlanState;
        const next = nextPlanState(previous, { plan, referralArr12m, trialExpired: !!trialExpired, cardAdded: !!change.cardOnFileAt });
        await tx.tenant.update({
            where: { id: tenantId },
            data: {
                ...columns,
                ...(newArr === undefined ? {} : { referralArr12m: BigInt(newArr) }),
                planState: next,
                trialLockedAt: lockedSince(next, tenant.trialLockedAt)
            }
        });
        const planChanged = plan !== tenant.plan;
        if (next === previous && !planChanged) {
            return;
        }
        this.txEventEmitter.emitAfterCommit(
            TenantEvents.PLAN_STATE_CHANGED,
            new TenantPlanStateChangedEvent(
                tenantId,
                tenantId,
                plan,
                next,
                previous,
                reasonFor(previous, next, planChanged),
                { referralArr: referralArrCapOf(plan), currency: PLAN_CAP_CURRENCY },
                referralArr12m,
                new Date()
            )
        );
    }
}

/**
 * The trial lock wins over the cap, and only a card on file lifts it (R-ACT-09); otherwise `cap_reached` once the
 * referral ARR reaches the plan's cap, `ok` below it (R-ACT-10).
 */
export function nextPlanState(
    current: PlanState,
    input: { plan: string; referralArr12m: number | null; trialExpired: boolean; cardAdded: boolean }
): PlanState {
    if (input.trialExpired || (current === PlanState.TRIAL_LOCKED && !input.cardAdded)) {
        return PlanState.TRIAL_LOCKED;
    }
    const cap = referralArrCapOf(input.plan);
    return cap !== null && input.referralArr12m !== null && input.referralArr12m >= cap ? PlanState.CAP_REACHED : PlanState.OK;
}

/** v5.5 R-ACT-09: the start of the 90 days after which the campaigns end; kept while locked, cleared by the card. */
function lockedSince(next: PlanState, since: Date | null): Date | null {
    return next === PlanState.TRIAL_LOCKED ? (since ?? new Date()) : null;
}

function reasonFor(previous: PlanState, next: PlanState, planChanged: boolean): PlanStateChangeReason {
    if (next === previous) {
        return PlanStateChangeReason.PLAN_CHANGED;
    }
    if (next === PlanState.TRIAL_LOCKED) {
        return PlanStateChangeReason.TRIAL_EXPIRED;
    }
    if (previous === PlanState.TRIAL_LOCKED) {
        return PlanStateChangeReason.CARD_ON_FILE;
    }
    if (planChanged) {
        return PlanStateChangeReason.PLAN_CHANGED;
    }
    return next === PlanState.CAP_REACHED ? PlanStateChangeReason.CAP_REACHED : PlanStateChangeReason.CAP_CLEARED;
}
