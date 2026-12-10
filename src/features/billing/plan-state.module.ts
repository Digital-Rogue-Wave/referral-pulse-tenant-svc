import { Module } from '@nestjs/common';

import { PlanStateService } from './plan-state.service';
import { ReferralArrService } from './referral-arr.service';

/**
 * The tenant's plan state and the referral ARR it is measured on (v5.3 R-ACT-09/10). Depends on nothing but global
 * infrastructure, so billing and the consumer of the service's queue both use it without importing each other.
 */
@Module({
    providers: [PlanStateService, ReferralArrService],
    exports: [PlanStateService, ReferralArrService]
})
export class PlanStateModule {}
