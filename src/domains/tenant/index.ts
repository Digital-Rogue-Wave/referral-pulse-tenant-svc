import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
    IsString,
    IsOptional,
    IsDateString,
    IsEmail,
    IsInt,
    Min,
    Max,
    IsNotEmpty,
    MaxLength,
    IsISO31661Alpha2,
    ValidateIf,
    ValidateNested,
    IsIn,
    IsUrl,
    IsEnum,
    Matches
} from 'class-validator';
import { Type } from 'class-transformer';

import { BillingPlanEnum } from '@common/enums/billing.enum';
import { BaseResponseMapper } from '@common/helper';

// ============================================================
// Enums (canonical definition lives in tenant.types.ts)
// ============================================================

import { SignupSource, TenantStatus } from './tenant.types';
export { SignupSource, TenantStatus };
export { CLOSURE_EXPORT_WINDOW_DAYS } from './tenant.types';
export { SignupDto } from './signup.dto';

// ============================================================
// Props (shape of the Prisma model)
// ============================================================

export interface TenantProps {
    id: string;
    name: string;
    slug: string;
    imageId?: string | null;
    status: string;
    paymentStatus: string;
    paymentStatusChangedAt?: Date | null;
    trialStartedAt?: Date | null;
    trialEndsAt?: Date | null;
    suspendedAt?: Date | null;
    lockedAt?: Date | null;
    lockUntil?: Date | null;
    lockReason?: string | null;
    deletionScheduledAt?: Date | null;
    deletionReason?: string | null;
    deletionDueAt?: Date | null;
    customDomain?: string | null;
    domainVerificationStatus?: string | null;
    domainVerificationToken?: string | null;
    billingCountry?: string | null;
    dataRegion: string;
    retentionMonths: number;
    metadata?: unknown;
    createdAt: Date;
    updatedAt: Date;
    deletedAt?: Date | null;
}

// ============================================================
// Request DTOs
// ============================================================

export class CreateTenantDto {
    @ApiProperty()
    @IsString()
    name!: string;

    @ApiProperty()
    @IsString()
    slug!: string;

    @ApiProperty({ description: 'ISO 3166-1 alpha-2 billing country (v5.2 DB Model §3: required)', example: 'DE' })
    @IsISO31661Alpha2()
    billingCountry!: string;
}

export class UpdateTenantDto {
    @ApiPropertyOptional()
    @IsOptional()
    @IsString()
    name?: string;

    @ApiPropertyOptional()
    @IsOptional()
    @IsString()
    customDomain?: string;

    // The Owner settings (billing country, legal address, VAT id, retention) live on PATCH /v1/tenant/settings
    // (v5.2 API §3.17); sent here they are refused as unknown fields.
}

/** The tenant's legal address (v5.2 DB Model §3 `tenants.legal_address`), as printed on its invoices. */
export class LegalAddressDto {
    @ApiProperty({ maxLength: 200 })
    @IsString()
    @IsNotEmpty()
    @MaxLength(200)
    line1!: string;

    @ApiPropertyOptional({ maxLength: 200 })
    @IsOptional()
    @IsString()
    @MaxLength(200)
    line2?: string;

    @ApiProperty({ maxLength: 20 })
    @IsString()
    @IsNotEmpty()
    @MaxLength(20)
    postalCode!: string;

    @ApiProperty({ maxLength: 100 })
    @IsString()
    @IsNotEmpty()
    @MaxLength(100)
    city!: string;

    @ApiPropertyOptional({ maxLength: 100 })
    @IsOptional()
    @IsString()
    @MaxLength(100)
    region?: string;

    @ApiProperty({ description: 'ISO 3166-1 alpha-2', example: 'DE' })
    @IsISO31661Alpha2()
    country!: string;
}

/** v5.3 DB Model §3 `tenants.payout_schedule`: when the batch worker builds and sends payout batches (R-RWD-07). */
export const PAYOUT_SCHEDULES = ['daily', 'weekly', 'manual'] as const;
export type PayoutSchedule = (typeof PAYOUT_SCHEDULES)[number];

/** v5.3 DB Model §3 `tenants.brand`: pre-filled from the website analysis, edited in Settings, used by the widget. */
export class TenantBrandDto {
    @ApiPropertyOptional({ example: 'https://acme.com/logo.svg' })
    @IsOptional()
    @IsUrl({ protocols: ['https'], require_protocol: true })
    @MaxLength(2048)
    logoUrl?: string;

    @ApiPropertyOptional({ example: '#1A73E8', description: 'Hex colour #RRGGBB' })
    @IsOptional()
    @Matches(/^#[0-9A-Fa-f]{6}$/)
    primaryColor?: string;

    @ApiPropertyOptional({ example: 'Inter', maxLength: 100 })
    @IsOptional()
    @IsString()
    @IsNotEmpty()
    @MaxLength(100)
    font?: string;
}

/**
 * `PATCH /v1/tenant/settings` (v5.2 API §3.17): billing country, legal address, VAT id and raw-data retention, in
 * JSON through the global validation pipe. Every field is optional; legal address and VAT id can be cleared with
 * null. A whole number of months outside 6–36 is answered 422 by the service (AC-US1.7.3-2), not 400 here.
 */
export class UpdateTenantSettingsDto {
    @ApiPropertyOptional({ description: 'ISO 3166-1 alpha-2; selects the lawful-contact notice wording and the payout tax rules' })
    @IsOptional()
    @IsISO31661Alpha2()
    billingCountry?: string;

    @ApiPropertyOptional({ type: LegalAddressDto, nullable: true })
    @IsOptional()
    @ValidateIf((_dto, value) => value !== null)
    @ValidateNested()
    @Type(() => LegalAddressDto)
    legalAddress?: LegalAddressDto | null;

    @ApiPropertyOptional({ type: String, nullable: true, maxLength: 32 })
    @IsOptional()
    @ValidateIf((_dto, value) => value !== null)
    @IsString()
    @IsNotEmpty()
    @MaxLength(32)
    vatId?: string | null;

    @ApiPropertyOptional({ minimum: 6, maximum: 36, description: 'Raw-data retention window in months (API §8.3)' })
    @IsOptional()
    @IsInt()
    retentionMonths?: number;

    @ApiPropertyOptional({ type: String, nullable: true, description: 'v5.3: entered at signup, confirmed at "New campaign"' })
    @IsOptional()
    @ValidateIf((_dto, value) => value !== null)
    @IsUrl({ protocols: ['http', 'https'], require_protocol: true })
    @MaxLength(2048)
    websiteUrl?: string | null;

    @ApiPropertyOptional({
        type: String,
        nullable: true,
        description: "v5.5: the client's privacy notice, linked from every invitation and shown at the claim"
    })
    @IsOptional()
    @ValidateIf((_dto, value) => value !== null)
    @IsUrl({ protocols: ['https'], require_protocol: true })
    @MaxLength(2048)
    privacyNoticeUrl?: string | null;

    @ApiPropertyOptional({ type: TenantBrandDto, nullable: true, description: 'v5.3: the widget brand' })
    @IsOptional()
    @ValidateIf((_dto, value) => value !== null)
    @ValidateNested()
    @Type(() => TenantBrandDto)
    brand?: TenantBrandDto | null;

    @ApiPropertyOptional({ enum: PAYOUT_SCHEDULES, description: 'Money configuration: changing it needs a sign-in from the last five minutes' })
    @IsOptional()
    @IsIn(PAYOUT_SCHEDULES)
    payoutSchedule?: PayoutSchedule;
}

/** `GET` and `PATCH /v1/tenant/settings`: the settings the Owner changes there. */
export class TenantSettingsResponse {
    @ApiProperty({ type: String, nullable: true, description: 'ISO 3166-1 alpha-2; null until the card is added or set here' })
    billingCountry!: string | null;

    @ApiProperty({ type: LegalAddressDto, nullable: true })
    legalAddress!: LegalAddressDto | null;

    @ApiProperty({ type: String, nullable: true })
    vatId!: string | null;

    @ApiProperty({ minimum: 6, maximum: 36 })
    retentionMonths!: number;

    @ApiProperty({ type: String, nullable: true })
    websiteUrl!: string | null;

    @ApiProperty({ type: String, nullable: true })
    privacyNoticeUrl!: string | null;

    @ApiProperty({ type: TenantBrandDto, nullable: true })
    brand!: TenantBrandDto | null;

    @ApiProperty({ enum: PAYOUT_SCHEDULES })
    payoutSchedule!: PayoutSchedule;
}

/** v5.5 API §3.17: the logo formats the widget shows, and the extension each is stored under. */
export const LOGO_TYPES = { 'image/png': 'png', 'image/svg+xml': 'svg', 'image/jpeg': 'jpg' } as const;
export type LogoContentType = keyof typeof LOGO_TYPES;
export const MAX_LOGO_BYTES = 1024 * 1024;

/** `POST /v1/tenant/brand/logo-upload` (US1.7.7). */
export class LogoUploadDto {
    @ApiProperty({ enum: Object.keys(LOGO_TYPES) })
    @IsIn(Object.keys(LOGO_TYPES))
    contentType!: LogoContentType;

    @ApiProperty({ minimum: 1, maximum: MAX_LOGO_BYTES })
    @IsInt()
    @Min(1)
    @Max(MAX_LOGO_BYTES)
    sizeBytes!: number;
}

/** Where to PUT the file, and what to send as `brand.logo_url` afterwards. */
export class LogoUploadResponse {
    @ApiProperty()
    uploadUrl!: string;

    @ApiProperty()
    publicUrl!: string;

    @ApiProperty()
    expiresAt!: Date;
}

export class TransferOwnershipDto {
    @ApiProperty()
    @IsString()
    newOwnerId!: string;
}

export class ScheduleDeletionDto {
    @ApiPropertyOptional()
    @IsOptional()
    @IsString()
    reason?: string;

    @ApiPropertyOptional()
    @IsOptional()
    @IsInt()
    @Min(1)
    @Max(90)
    daysUntilDeletion?: number;
}

export class CancelDeletionDto {
    @ApiPropertyOptional()
    @IsOptional()
    @IsString()
    reason?: string;
}

export class LockTenantDto {
    @ApiProperty()
    @IsString()
    reason!: string;

    /**
     * The acting user's own password, re-confirmed via Ory Kratos. Locking a
     * tenant is destructive and not self-service reversible, so a valid session
     * alone is not sufficient authority — see REFER-353.
     */
    @ApiProperty({ description: "The acting user's password, re-confirmed before a destructive action" })
    @IsString()
    @IsNotEmpty()
    password!: string;

    @ApiPropertyOptional()
    @IsOptional()
    @IsDateString()
    lockUntil?: string;
}

export class UnlockTenantDto {
    @ApiPropertyOptional()
    @IsOptional()
    @IsString()
    reason?: string;

    /** Re-confirmed for the same reason as locking — see {@link LockTenantDto.password}. */
    @ApiProperty({ description: "The acting user's password, re-confirmed before a destructive action" })
    @IsString()
    @IsNotEmpty()
    password!: string;
}

/** Platform-admin lock: a reason is mandatory (it is audited); `lock_until` makes it expire on its own. */
export class AdminLockTenantDto {
    @ApiProperty()
    @IsString()
    @IsNotEmpty()
    @MaxLength(500)
    reason!: string;

    @ApiPropertyOptional({ format: 'date-time' })
    @IsOptional()
    @IsDateString()
    lockUntil?: string;
}

/**
 * Platform-admin tenant creation (v5.3 API §3.17 `POST /platform/v1/tenants`: `{company_name, owner_email, website_url?,
 * plan?}`): the client's Owner joins through the invitation sent to `owner_email`. `slug` and `billing_country` are kept
 * as optional extras (continuation rule).
 */
export class AdminCreateTenantDto {
    @ApiProperty()
    @IsString()
    @IsNotEmpty()
    @MaxLength(255)
    companyName!: string;

    @ApiPropertyOptional({ description: 'Derived from the company name when omitted' })
    @IsOptional()
    @IsString()
    @IsNotEmpty()
    @MaxLength(63)
    slug?: string;

    @ApiProperty()
    @IsEmail()
    ownerEmail!: string;

    @ApiPropertyOptional({ enum: BillingPlanEnum, description: 'v5.3: the plan the tenant starts on; trial when omitted' })
    @IsOptional()
    @IsEnum(BillingPlanEnum)
    plan?: BillingPlanEnum;

    @ApiPropertyOptional({
        description: 'ISO 3166-1 alpha-2 billing country (v5.3 DB Model §3: nullable, set later from Stripe or Settings)',
        example: 'DE'
    })
    @IsOptional()
    @IsISO31661Alpha2()
    billingCountry?: string;

    @ApiPropertyOptional({ example: 'https://acme.com', description: 'v5.3 API §3.17: optional on the platform create' })
    @IsOptional()
    @IsUrl({ protocols: ['http', 'https'], require_protocol: true })
    @MaxLength(2048)
    websiteUrl?: string;
}

export class SuspendTenantDto {
    @ApiProperty()
    @IsString()
    reason!: string;
}

// ============================================================
// Responses
// ============================================================

export class TenantResponse {
    @ApiProperty()
    id!: string;

    @ApiProperty()
    name!: string;

    @ApiProperty()
    slug!: string;

    @ApiPropertyOptional()
    imageId?: string | null;

    @ApiProperty({ enum: TenantStatus })
    status!: string;

    @ApiProperty()
    paymentStatus!: string;

    @ApiPropertyOptional()
    paymentStatusChangedAt?: Date | null;

    @ApiPropertyOptional()
    trialStartedAt?: Date | null;

    @ApiPropertyOptional()
    trialEndsAt?: Date | null;

    @ApiPropertyOptional()
    suspendedAt?: Date | null;

    @ApiPropertyOptional()
    lockedAt?: Date | null;

    @ApiPropertyOptional()
    lockUntil?: Date | null;

    @ApiPropertyOptional()
    lockReason?: string | null;

    @ApiPropertyOptional()
    deletionScheduledAt?: Date | null;

    @ApiPropertyOptional()
    deletionReason?: string | null;

    @ApiPropertyOptional()
    deletionDueAt?: Date | null;

    @ApiPropertyOptional()
    customDomain?: string | null;

    @ApiPropertyOptional()
    domainVerificationStatus?: string | null;

    @ApiPropertyOptional()
    domainVerificationToken?: string | null;

    @ApiPropertyOptional({ description: 'ISO 3166-1 alpha-2 billing country' })
    billingCountry?: string | null;

    @ApiProperty({ example: 'eu-central-1' })
    dataRegion!: string;

    @ApiProperty({ minimum: 6, maximum: 36 })
    retentionMonths!: number;

    @ApiPropertyOptional()
    metadata?: unknown;

    @ApiProperty()
    createdAt!: Date;

    @ApiProperty()
    updatedAt!: Date;

    @ApiPropertyOptional()
    deletedAt?: Date | null;
}

export class TenantProfileResponse extends TenantResponse {
    @ApiPropertyOptional()
    memberCount?: number;
}

export class DomainStatusResponse {
    @ApiProperty()
    customDomain!: string | null;

    @ApiProperty()
    domainVerificationStatus!: string | null;

    @ApiPropertyOptional()
    domainVerificationToken?: string | null;
}

export class SubdomainAvailabilityResponse {
    @ApiProperty()
    subdomain!: string;

    @ApiProperty()
    available!: boolean;

    @ApiPropertyOptional()
    message?: string;
}

export class DeletionScheduledResponse {
    @ApiProperty()
    tenantId!: string;

    @ApiProperty()
    deletionScheduledAt!: Date;

    @ApiProperty({ description: 'When the tenant and its data are deleted, unless the deletion is cancelled first' })
    deletionDueAt!: Date;

    @ApiPropertyOptional()
    deletionReason?: string | null;
}

/** A closing account: read and export only until `exportWindowEndsAt`, then its data is deleted (`tenant.closed`). */
export class TenantClosureResponse {
    @ApiProperty()
    tenantId!: string;

    @ApiProperty({ enum: ['active', 'closing'] })
    status!: string;

    @ApiPropertyOptional({ type: Date, nullable: true })
    closingAt!: Date | null;

    @ApiPropertyOptional({ type: Date, nullable: true })
    exportWindowEndsAt!: Date | null;
}

export class TenantStatsDto {
    @ApiProperty()
    activeCampaigns!: number;

    @ApiProperty()
    totalReferrers!: number;

    @ApiProperty()
    totalReferralsThisMonth!: number;

    @ApiProperty()
    totalRevenue!: number;

    @ApiProperty()
    pendingPayouts!: number;

    @ApiProperty()
    planUsagePercentage!: number;
}

// ============================================================
// Mapper
// ============================================================

class TenantResponseMapper extends BaseResponseMapper<TenantProps, TenantResponse> {
    constructor() {
        super(TenantResponse);
    }

    /**
     * Explicit field list, as for API keys (NOTE.md K6): `widget_signing_secrets` is never part of a response
     * (only the widget-secret routes serve it), and a new column stays private until listed here.
     */
    override toResponse(entity: TenantProps): TenantResponse {
        return Object.assign(new TenantResponse(), {
            id: entity.id,
            name: entity.name,
            slug: entity.slug,
            imageId: entity.imageId ?? null,
            status: entity.status,
            paymentStatus: entity.paymentStatus,
            paymentStatusChangedAt: entity.paymentStatusChangedAt ?? null,
            trialStartedAt: entity.trialStartedAt ?? null,
            trialEndsAt: entity.trialEndsAt ?? null,
            suspendedAt: entity.suspendedAt ?? null,
            lockedAt: entity.lockedAt ?? null,
            lockUntil: entity.lockUntil ?? null,
            lockReason: entity.lockReason ?? null,
            deletionScheduledAt: entity.deletionScheduledAt ?? null,
            deletionReason: entity.deletionReason ?? null,
            deletionDueAt: entity.deletionDueAt ?? null,
            customDomain: entity.customDomain ?? null,
            domainVerificationStatus: entity.domainVerificationStatus ?? null,
            domainVerificationToken: entity.domainVerificationToken ?? null,
            billingCountry: entity.billingCountry ?? null,
            dataRegion: entity.dataRegion,
            retentionMonths: entity.retentionMonths,
            metadata: entity.metadata ?? null,
            createdAt: entity.createdAt,
            updatedAt: entity.updatedAt,
            deletedAt: entity.deletedAt ?? null
        });
    }
}

export const tenantResponseMapper = new TenantResponseMapper();

/** v5.5 US1.1.7: the Owner of a tenant a platform admin created, and how long their account-setup link lasts. */
export class OwnerSetupResponse {
    @ApiProperty()
    ownerUserId!: string;

    @ApiProperty()
    ownerEmail!: string;

    @ApiProperty({ description: 'The link itself is only ever in the email to the Owner' })
    setupLinkExpiresAt!: Date;
}

/** US1.1.1: the tenant a platform admin created, and its Owner. */
export class AdminTenantCreatedResponse {
    @ApiProperty({ type: () => TenantResponse })
    tenant!: TenantResponse;

    @ApiProperty({ type: () => OwnerSetupResponse })
    owner!: OwnerSetupResponse;
}

/** One active widget signing secret (v5.2 API §3.17, US1.5.5). */
export class WidgetSigningSecretResponse {
    @ApiProperty({ description: 'Put it in the widget token header: it selects this secret' })
    kid!: string;

    @ApiProperty({ description: '32 bytes as 64 hex characters: sign the widget token (HS256, 1-hour expiry) with it' })
    secret!: string;

    @ApiProperty()
    createdAt!: Date;

    @ApiProperty({ type: Date, nullable: true, description: 'Null for the newest secret; the previous one verifies until 7 days after a rotation' })
    expiresAt!: Date | null;
}

/**
 * `GET /v1/tenant/widget-secret` and its rotation (Owner), and Event Ingestion's service read: the one or two
 * active secrets, newest first. Shown in full: they are the client backend's signing material.
 */
export class WidgetSigningSecretsResponse {
    @ApiProperty({ type: () => [WidgetSigningSecretResponse] })
    secrets!: WidgetSigningSecretResponse[];
}

/** `GET /v1/tenant` (v5.3 API §3.17, US1.7.3): the tenant record. */
export class TenantRecordResponse {
    @ApiProperty()
    id!: string;

    @ApiProperty()
    name!: string;

    @ApiProperty()
    slug!: string;

    @ApiProperty({ description: 'The platform plan (Stripe Billing is the store of record)' })
    plan!: string;

    @ApiProperty({ type: String, nullable: true, description: 'ISO 3166-1 alpha-2' })
    billingCountry!: string | null;

    @ApiProperty({ minimum: 6, maximum: 36 })
    retentionMonths!: number;

    @ApiProperty()
    dataRegion!: string;

    @ApiProperty({ enum: ['ok', 'trial_locked', 'cap_reached'], description: 'v5.3 R-ACT-09/10' })
    planState!: string;

    @ApiProperty({ type: Date })
    trialEndsAt!: Date;

    @ApiProperty({ description: 'A card is on file (Stripe Billing)' })
    cardOnFile!: boolean;

    @ApiProperty({ description: 'ISO 4217: the currency of cross-campaign totals' })
    reportingCurrency!: string;

    @ApiProperty({ type: String, nullable: true })
    websiteUrl!: string | null;

    @ApiProperty({ type: String, nullable: true })
    privacyNoticeUrl!: string | null;

    @ApiProperty({ type: TenantBrandDto, nullable: true })
    brand!: TenantBrandDto | null;

    @ApiProperty({ enum: PAYOUT_SCHEDULES })
    payoutSchedule!: PayoutSchedule;
}

// Re-export events for convenience
export * from './events/tenant.events';
