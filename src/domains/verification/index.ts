import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsEnum, IsOptional, IsString, MaxLength, MinLength } from 'class-validator';

import { VerificationRecordStatus, VerificationStatus } from '@domains/tenant/tenant.types';

/** One company verification, as the Owner sees it (`GET /v1/verification`, E1 D15). No reviewer id: internal. */
export class CompanyVerificationSummary {
    @ApiProperty()
    id!: string;

    @ApiProperty({ enum: VerificationRecordStatus })
    status!: string;

    @ApiPropertyOptional({ nullable: true, description: 'Why it was rejected' })
    reason!: string | null;

    @ApiPropertyOptional({ nullable: true })
    provider!: string | null;

    @ApiProperty()
    submittedAt!: string;

    @ApiPropertyOptional({ nullable: true })
    reviewedAt!: string | null;
}

/** The Owner's next step for each status (v5.2 API §3.17 `GET /v1/verification`: "status, reviewer notes, next step"). */
export enum VerificationNextStep {
    START_VERIFICATION = 'start_verification',
    WAIT_FOR_REVIEW = 'wait_for_review',
    RESUBMIT = 'resubmit',
    NONE = 'none'
}

export const NEXT_STEP_BY_STATUS: Readonly<Record<VerificationStatus, VerificationNextStep>> = {
    [VerificationStatus.UNVERIFIED]: VerificationNextStep.START_VERIFICATION,
    [VerificationStatus.PENDING_REVIEW]: VerificationNextStep.WAIT_FOR_REVIEW,
    [VerificationStatus.REJECTED]: VerificationNextStep.RESUBMIT,
    [VerificationStatus.VERIFIED]: VerificationNextStep.NONE
};

export class CompanyVerificationResponse {
    @ApiProperty({ enum: VerificationStatus, description: "The tenant's verification status" })
    status!: string;

    @ApiPropertyOptional({ type: CompanyVerificationSummary, nullable: true, description: 'The latest company verification, if any' })
    verification!: CompanyVerificationSummary | null;

    @ApiProperty({ enum: VerificationNextStep, description: "What the Owner does next (API §3.17 'next step')" })
    nextStep!: VerificationNextStep;
}

/** `POST /v1/verification`: where the Owner completes the provider's check. The status moves only on the provider's callback. */
export class VerificationSessionResponse {
    @ApiProperty({
        enum: [VerificationStatus.UNVERIFIED, VerificationStatus.REJECTED],
        description: "The tenant's status, unchanged by opening a session"
    })
    status!: string;

    @ApiProperty()
    verificationId!: string;

    @ApiProperty()
    provider!: string;

    @ApiProperty({ description: "The provider's hosted verification page" })
    providerUrl!: string;
}

/** A verification in the Super Admin's review list (E1 D15, US1.6.2). */
export class AdminVerificationResponse {
    @ApiProperty()
    id!: string;

    @ApiProperty()
    tenantId!: string;

    @ApiProperty()
    tenantName!: string;

    @ApiProperty({ enum: VerificationRecordStatus })
    status!: string;

    @ApiPropertyOptional({ nullable: true })
    reason!: string | null;

    @ApiProperty()
    submittedAt!: string;

    @ApiPropertyOptional({ nullable: true })
    reviewedAt!: string | null;

    @ApiPropertyOptional({ nullable: true })
    reviewedBy!: string | null;
}

/** One verification with its evidence: the provider's reference and result. Reading it is audit-logged. */
export class AdminVerificationDetailResponse extends AdminVerificationResponse {
    @ApiPropertyOptional({ nullable: true, type: Object })
    evidence!: Record<string, unknown> | null;
}

export class AdminVerificationQueryDto {
    @ApiPropertyOptional({ enum: VerificationRecordStatus, default: VerificationRecordStatus.PENDING_REVIEW })
    @IsOptional()
    @IsEnum(VerificationRecordStatus)
    status?: VerificationRecordStatus;
}

/** US1.6.2 AC1: verify and reject both need a reason, which goes on the audit trail (and to the Owner when rejected). */
export class VerificationDecisionDto {
    @ApiProperty({ minLength: 3, maxLength: 1000 })
    @IsString()
    @MinLength(3)
    @MaxLength(1000)
    reason!: string;
}
