import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class PlanDto {
    @ApiProperty()
    id!: string;

    @ApiProperty()
    name!: string;

    @ApiPropertyOptional({ nullable: true })
    stripePriceId!: string | null;

    @ApiPropertyOptional({ nullable: true })
    stripeProductId!: string | null;

    @ApiPropertyOptional({ nullable: true })
    interval!: string | null;

    @ApiProperty({
        description: 'v5.3 Product Spec R-ACT-10: the trailing-12-month referral ARR cap in minor units (null: no cap); nothing is counted'
    })
    cap!: { referralArr: number | null; currency: string };

    @ApiPropertyOptional({ nullable: true })
    tenantId!: string | null;

    @ApiProperty()
    isActive!: boolean;

    @ApiProperty()
    manualInvoicing!: boolean;

    @ApiPropertyOptional({ nullable: true })
    metadata!: Record<string, unknown> | null;

    @ApiPropertyOptional({
        nullable: true,
        description: 'Display price in minor units, as Stripe bills it; null until the plan sync has seen a Stripe price'
    })
    price!: { amount: number; currency: string } | null;

    @ApiProperty()
    createdAt!: Date;

    @ApiProperty()
    updatedAt!: Date;

    @ApiPropertyOptional({ nullable: true })
    deletedAt!: Date | null;
}
