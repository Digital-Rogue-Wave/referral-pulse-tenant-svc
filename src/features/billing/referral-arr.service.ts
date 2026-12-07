import { Injectable } from '@nestjs/common';

import { DatabaseService } from '@app/database/database.service';
import { referralArrCapOf } from '@common/enums/billing.enum';
import { AppLoggerService } from '@common/logging/app-logger.service';
import { PlanState } from '@domains/tenant/tenant.types';

/** v5.3 Event Model `analytics.referral_arr_computed`, as far as this service reads it. */
export interface ReferralArrSignal {
    tenantId: string;
    /** Minor units, in the tenant's billing currency. */
    referralArr12m: number;
    computedAt: Date;
}

export type ReferralArrOutcome = 'applied' | 'stale' | 'unknown_tenant';

/**
 * Keeps the tenant's trailing-12-month referral ARR and its plan state against the plan cap (v5.3 Product Spec R-ACT-10).
 * Analytics computes the ARR daily; `GET /v1/billing/plan` reads the last value. Called off the bus, inside the
 * signal's tenant context (row-level security).
 */
@Injectable()
export class ReferralArrService {
    constructor(
        private readonly prisma: DatabaseService,
        private readonly logger: AppLoggerService
    ) {
        this.logger.setContext(ReferralArrService.name);
    }

    async record(signal: ReferralArrSignal): Promise<ReferralArrOutcome> {
        const tenant = await this.prisma.tenant.findUnique({
            where: { id: signal.tenantId },
            select: { plan: true, planState: true, referralArrComputedAt: true }
        });
        if (!tenant) {
            return 'unknown_tenant';
        }
        // A redelivered or late computation never overwrites a newer one.
        if (tenant.referralArrComputedAt && tenant.referralArrComputedAt >= signal.computedAt) {
            return 'stale';
        }
        const planState = planStateAgainstCap(tenant.planState as PlanState, tenant.plan, signal.referralArr12m);
        await this.prisma.tenant.update({
            where: { id: signal.tenantId },
            data: { referralArr12m: BigInt(signal.referralArr12m), referralArrComputedAt: signal.computedAt, planState }
        });
        if (planState !== tenant.planState) {
            this.logger.log('Plan state changed by the referral ARR', { tenantId: signal.tenantId, from: tenant.planState, to: planState });
        }
        return 'applied';
    }
}

/**
 * `cap_reached` once the referral ARR reaches the plan's cap, `ok` below it (R-ACT-10). The trial lock wins over the cap:
 * only a card on file lifts it (R-ACT-09).
 */
export function planStateAgainstCap(current: PlanState, plan: string, referralArr12m: number): PlanState {
    if (current === PlanState.TRIAL_LOCKED) {
        return current;
    }
    const cap = referralArrCapOf(plan);
    return cap !== null && referralArr12m >= cap ? PlanState.CAP_REACHED : PlanState.OK;
}
