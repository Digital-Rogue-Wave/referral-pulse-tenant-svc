import { UsageMetricSummaryDto } from './usage-summary.dto';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { BillingPlanEnum, PaymentStatusEnum, SubscriptionStatusEnum } from '@common/enums/billing.enum';

/** The month (UTC) the usage counters cover. */
export class PlanPeriodDto {
    @ApiProperty({ example: '2026-12-01T00:00:00.000Z' })
    start!: string;

    @ApiProperty({ example: '2027-01-01T00:00:00.000Z' })
    end!: string;
}

export class SubscriptionStatusDto {
    @ApiProperty({
        enum: ['free', 'starter', 'growth', 'scale', 'enterprise'],
        description: '`tenants.plan` (v5.2 DB Model §3), as `GET /v1/tenant` gives it'
    })
    plan!: string;

    @ApiProperty({
        type: () => PlanPeriodDto,
        description: 'The calendar month (UTC) the usage counters cover; the Stripe billing period end is `stripeCurrentPeriodEnd`'
    })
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

    @ApiProperty({ type: () => UsageMetricSummaryDto, isArray: true, description: 'Usage counters against the plan limits' })
    usage!: UsageMetricSummaryDto[];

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
