import { Module } from '@nestjs/common';

import { ReferralArrService } from './referral-arr.service';

/**
 * The referral ARR the plan cap is measured on. Depends on nothing but global infrastructure, so the consumer of the
 * service's queue can use it without importing BillingModule.
 */
@Module({
    providers: [ReferralArrService],
    exports: [ReferralArrService]
})
export class ReferralArrModule {}
