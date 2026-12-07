import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { BillingPlanEnum, PaymentStatusEnum, SubscriptionStatusEnum } from '@common/enums/billing.enum';
import { PlanState } from '@domains/tenant/tenant.types';

export class PlanCapDto {
    @ApiProperty({ nullable: true, example: 5000000, description: 'Minor units; null: no cap (trial, Enterprise)' })
    referralArr!: number | null;

    @ApiProperty({ example: 'EUR' })
    currency!: string;
}

export class ReferralArrUsageDto {
    @ApiProperty({ nullable: true, description: 'Minor units; null until Analytics has computed it once' })
    referralArr12m!: number | null;

    @ApiProperty({ nullable: true })
    computedAt!: Date | null;
}

/** The current Stripe billing period, or the trial window while there is no subscription. */
export class PlanPeriodDto {
    @ApiProperty({ example: '2026-12-01T00:00:00.000Z' })
    start!: string;

    @ApiProperty({ example: '2027-01-01T00:00:00.000Z' })
    end!: string;
}

export class SubscriptionStatusDto {
    @ApiProperty({ enum: BillingPlanEnum, description: '`tenants.plan` (v5.3 DB Model §3), as `GET /v1/tenant` gives it' })
    plan!: string;

    @ApiProperty({ enum: PlanState, description: 'v5.3 R-ACT-09/10: `trial_locked` after an unpaid trial, `cap_reached` at the plan cap' })
    planState!: PlanState;

    @ApiProperty({ description: 'A card is on file in Stripe (`tenants.card_on_file_at`)' })
    cardOnFile!: boolean;

    @ApiProperty({ type: () => PlanCapDto, description: "The plan's trailing-12-month referral ARR cap (Product Spec R-ACT-10)" })
    cap!: PlanCapDto;

    @ApiProperty({ type: () => ReferralArrUsageDto, description: 'The last referral ARR computed by Analytics' })
    usage!: ReferralArrUsageDto;

    @ApiProperty({ type: () => PlanPeriodDto, description: 'The current Stripe billing period, else the trial window' })
    period!: PlanPeriodDto;

    @ApiProperty({ enum: SubscriptionStatusEnum })
    subscriptionStatus!: SubscriptionStatusEnum;

    @ApiProperty({ enum: PaymentStatusEnum })
    paymentStatus!: PaymentStatusEnum;

    @ApiPropertyOptional({ nullable: true })
    stripeCustomerId!: string | null;

    @ApiPropertyOptional({ nullable: true })
    stripeSubscriptionId!: string | null;

    @ApiPropertyOptional({ nullable: true })
    stripeTransactionId!: string | null;

    @ApiPropertyOptional({ nullable: true })
    trialActive?: boolean;

    @ApiPropertyOptional({ nullable: true })
    trialEndsAt!: Date | null;

    @ApiPropertyOptional({ nullable: true })
    trialDaysRemaining!: number | null;

    @ApiPropertyOptional({ nullable: true })
    planUsagePercentage!: number | null;

    @ApiPropertyOptional({ nullable: true })
    stripeSubscriptionStatus!: string | null;

    @ApiPropertyOptional({ nullable: true })
    stripeCurrentPeriodEnd!: string | null;

    @ApiPropertyOptional({ nullable: true })
    stripePeriodDaysRemaining!: number | null;

    @ApiPropertyOptional({ nullable: true })
    stripeCancelAtPeriodEnd!: boolean | null;

    @ApiPropertyOptional({ enum: BillingPlanEnum, nullable: true })
    pendingDowngradePlan!: BillingPlanEnum | null;

    @ApiPropertyOptional({ nullable: true })
    downgradeScheduledAt!: Date | null;

    @ApiPropertyOptional({ nullable: true })
    cancellationReason!: string | null;

    @ApiPropertyOptional({ nullable: true })
    cancellationRequestedAt!: Date | null;

    @ApiPropertyOptional({ nullable: true })
    cancellationEffectiveAt!: Date | null;
}
