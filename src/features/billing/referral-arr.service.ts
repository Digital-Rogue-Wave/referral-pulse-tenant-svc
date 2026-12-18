import { Injectable } from '@nestjs/common';

import { DatabaseService } from '@app/database/database.service';
import { AppLoggerService } from '@common/logging/app-logger.service';

import { PlanStateService } from './plan-state.service';

/** v5.3 Event Model `analytics.referral_arr_computed`, as far as this service reads it. */
export interface ReferralArrSignal {
    tenantId: string;
    /** Minor units of EUR (v5.5 Event Model), the currency of the plan caps. */
    referralArr12m: number;
    computedAt: Date;
}

export type ReferralArrOutcome = 'applied' | 'stale' | 'unknown_tenant';

/**
 * Keeps the tenant's trailing-12-month referral ARR (v5.3 Product Spec R-ACT-10); the plan state against the cap follows
 * through PlanStateService. Analytics computes the ARR daily; `GET /v1/billing/plan` reads the last value. Called off
 * the bus, inside the signal's tenant context (row-level security).
 */
@Injectable()
export class ReferralArrService {
    constructor(
        private readonly prisma: DatabaseService,
        private readonly logger: AppLoggerService,
        private readonly planState: PlanStateService
    ) {
        this.logger.setContext(ReferralArrService.name);
    }

    async record(signal: ReferralArrSignal): Promise<ReferralArrOutcome> {
        return this.prisma.$transaction(async (tx) => {
            const tenant = await tx.tenant.findUnique({ where: { id: signal.tenantId }, select: { referralArrComputedAt: true } });
            if (!tenant) {
                return 'unknown_tenant';
            }
            // A redelivered or late computation never overwrites a newer one.
            if (tenant.referralArrComputedAt && tenant.referralArrComputedAt >= signal.computedAt) {
                return 'stale';
            }
            await this.planState.apply(tx, signal.tenantId, { referralArr12m: signal.referralArr12m, referralArrComputedAt: signal.computedAt });
            return 'applied';
        });
    }
}
