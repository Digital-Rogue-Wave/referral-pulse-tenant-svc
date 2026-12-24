import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsBoolean, IsEnum, IsNotEmpty, IsObject, IsOptional, IsString, Length, MaxLength, ValidateNested } from 'class-validator';

import { BaseDomainEvent } from '@domains/common/events';

// ============================================================
// Enums
// ============================================================

/**
 * The providers a Connection may be for (v5.5 API §3.16, DB §3 `connections.provider`). Real vendors, not categories:
 * the platform calls each provider's own API, so it must know which one it is. The ten that send callbacks are
 * mirrored by event-svc's `InboundProvider`; `zapier` has no receiver (it is outbound through webhook subscriptions).
 */
export enum ConnectionProvider {
    STRIPE = 'stripe',
    PADDLE = 'paddle',
    CHARGEBEE = 'chargebee',
    PAYPAL = 'paypal',
    TREMENDOUS = 'tremendous',
    BORDERLESS = 'borderless',
    RUNA = 'runa',
    TANGO = 'tango',
    HUBSPOT = 'hubspot',
    PIPEDRIVE = 'pipedrive',
    SALESFORCE = 'salesforce',
    ZAPIER = 'zapier',
    // v5.7 API §3.16: survey tools (Feedback Pulse) and email platforms (Newsletter Pulse).
    TYPEFORM = 'typeform',
    SURVEYMONKEY = 'surveymonkey',
    TALLY = 'tally',
    KIT = 'kit',
    MAILCHIMP = 'mailchimp',
    MAILERLITE = 'mailerlite'
}

/** v5.2 API §3.16: inbound (provider → platform webhooks), outbound (platform → provider calls) or both. */
export enum ConnectionDirection {
    INBOUND = 'inbound',
    OUTBOUND = 'outbound',
    BOTH = 'both'
}

/** v5.2 DB §3 `connections.status`: pending until the first verified callback or a successful outbound test. */
export enum ConnectionStatus {
    PENDING_VERIFICATION = 'pending_verification',
    ACTIVE = 'active',
    REVOKED = 'revoked'
}

/** v5.5 DB §3 `connections.purpose`: what the tenant uses the provider for. Tremendous also serves gift cards. */
export enum ConnectionPurpose {
    BILLING = 'billing',
    PAYOUT = 'payout',
    GIFT_CARD = 'gift_card',
    CRM = 'crm',
    AUTOMATION = 'automation',
    SURVEY = 'survey',
    EMAIL_PLATFORM = 'email_platform'
}

export const PURPOSE_OF: Readonly<Record<ConnectionProvider, ConnectionPurpose>> = {
    [ConnectionProvider.STRIPE]: ConnectionPurpose.BILLING,
    [ConnectionProvider.PADDLE]: ConnectionPurpose.BILLING,
    [ConnectionProvider.CHARGEBEE]: ConnectionPurpose.BILLING,
    [ConnectionProvider.PAYPAL]: ConnectionPurpose.PAYOUT,
    [ConnectionProvider.TREMENDOUS]: ConnectionPurpose.PAYOUT,
    [ConnectionProvider.BORDERLESS]: ConnectionPurpose.PAYOUT,
    [ConnectionProvider.RUNA]: ConnectionPurpose.GIFT_CARD,
    [ConnectionProvider.TANGO]: ConnectionPurpose.GIFT_CARD,
    [ConnectionProvider.HUBSPOT]: ConnectionPurpose.CRM,
    [ConnectionProvider.PIPEDRIVE]: ConnectionPurpose.CRM,
    [ConnectionProvider.SALESFORCE]: ConnectionPurpose.CRM,
    [ConnectionProvider.ZAPIER]: ConnectionPurpose.AUTOMATION,
    [ConnectionProvider.TYPEFORM]: ConnectionPurpose.SURVEY,
    [ConnectionProvider.SURVEYMONKEY]: ConnectionPurpose.SURVEY,
    [ConnectionProvider.TALLY]: ConnectionPurpose.SURVEY,
    [ConnectionProvider.KIT]: ConnectionPurpose.EMAIL_PLATFORM,
    [ConnectionProvider.MAILCHIMP]: ConnectionPurpose.EMAIL_PLATFORM,
    [ConnectionProvider.MAILERLITE]: ConnectionPurpose.EMAIL_PLATFORM
};

/**
 * The provider matrix fixes the direction (v5.5 API §3.16): billing providers send webhooks, and are also called once
 * their restricted key is there (`both`); payout and gift-card providers are called and send status callbacks; CRMs send contacts and receive leads; Zapier only receives,
 * through `POST /v1/webhooks`.
 */
export const DIRECTION_OF: Readonly<Record<ConnectionProvider, ConnectionDirection>> = {
    [ConnectionProvider.STRIPE]: ConnectionDirection.INBOUND,
    [ConnectionProvider.PADDLE]: ConnectionDirection.INBOUND,
    [ConnectionProvider.CHARGEBEE]: ConnectionDirection.INBOUND,
    [ConnectionProvider.PAYPAL]: ConnectionDirection.BOTH,
    [ConnectionProvider.TREMENDOUS]: ConnectionDirection.BOTH,
    [ConnectionProvider.BORDERLESS]: ConnectionDirection.BOTH,
    [ConnectionProvider.RUNA]: ConnectionDirection.BOTH,
    [ConnectionProvider.TANGO]: ConnectionDirection.BOTH,
    [ConnectionProvider.HUBSPOT]: ConnectionDirection.BOTH,
    [ConnectionProvider.PIPEDRIVE]: ConnectionDirection.BOTH,
    [ConnectionProvider.SALESFORCE]: ConnectionDirection.BOTH,
    [ConnectionProvider.ZAPIER]: ConnectionDirection.OUTBOUND,
    [ConnectionProvider.TYPEFORM]: ConnectionDirection.INBOUND,
    [ConnectionProvider.SURVEYMONKEY]: ConnectionDirection.INBOUND,
    [ConnectionProvider.TALLY]: ConnectionDirection.INBOUND,
    [ConnectionProvider.KIT]: ConnectionDirection.INBOUND,
    [ConnectionProvider.MAILCHIMP]: ConnectionDirection.INBOUND,
    [ConnectionProvider.MAILERLITE]: ConnectionDirection.INBOUND
};

export const isConnectionProvider = (value: string): value is ConnectionProvider => (Object.values(ConnectionProvider) as string[]).includes(value);

export const receivesCallbacks = (direction: string): boolean => direction === ConnectionDirection.INBOUND || direction === ConnectionDirection.BOTH;

/** v5.2 API §3.16: "old secret honoured for 24 h" after a rotation. */
export const PREVIOUS_SIGNING_SECRET_GRACE_MS = 24 * 60 * 60 * 1000;

// ============================================================
// Props (shape of the Prisma model)
// ============================================================

export interface ConnectionProps {
    id: string;
    tenantId: string;
    provider: string;
    purpose: string;
    direction: string;
    status: string;
    name?: string | null;
    credentialsEncrypted?: string | null;
    signingSecretEncrypted?: string | null;
    previousSigningSecretEncrypted?: string | null;
    previousSecretValidUntil?: Date | null;
    config: unknown;
    sources?: unknown;
    lastVerifiedAt?: Date | null;
    lastSyncAt?: Date | null;
    createdBy?: string | null;
    createdAt: Date;
    updatedAt: Date;
    revokedAt?: Date | null;
}

/** What is kept of one form or list a campaign names on a survey or email-platform connection (v5.7 API §3.16). */
export interface ConnectionSource {
    /** The webhook this service created at the provider; null where the Owner creates it. */
    webhookId: string | null;
    signingSecretEncrypted: string | null;
    /** ISO time of the first signed response Event Ingestion received from the form. */
    firstReceivedAt: string | null;
}

/** By the provider's own id of the form or list. */
export type ConnectionSources = Record<string, ConnectionSource>;

export const sourcesOf = (row: { sources?: unknown }): ConnectionSources => (row.sources ?? {}) as ConnectionSources;

/** It becomes part of the provider's URL and a key of `sources`. */
export const isSourceId = (value: string): boolean => /^[A-Za-z0-9_-]{1,100}$/.test(value);

/** The outbound credentials of a connection, opened; never the inbound signing secret. */
export interface OutboundCredentials {
    apiKey?: string;
}

// ============================================================
// DTOs
// ============================================================

/**
 * v5.5 API §3.16 `credentials`: write-only, never returned. Which fields a provider takes:
 * - `signing_secret`: the inbound webhook secret of the billing, payout and gift-card providers;
 * - `basic_auth_user` + `basic_auth_password`: Chargebee (with the provider IP allowlist in `config.allowed_ips`);
 * - `restricted_key`: what a billing provider is called with (Paddle, Chargebee: an API key with the same permissions);
 * - `api_key`: the outbound credential of PayPal, Borderless, Runa and Tango.
 * HubSpot, Salesforce and Tremendous are authorised through `connect_link` in the response and take no outbound credential.
 */
export class ConnectionCredentialsDto {
    @ApiPropertyOptional({ minLength: 16, maxLength: 500 })
    @IsOptional()
    @IsString()
    @Length(16, 500)
    signingSecret?: string;

    @ApiPropertyOptional({ maxLength: 200 })
    @IsOptional()
    @IsString()
    @Length(1, 200)
    basicAuthUser?: string;

    @ApiPropertyOptional({ maxLength: 200 })
    @IsOptional()
    @IsString()
    @Length(8, 200)
    basicAuthPassword?: string;

    @ApiPropertyOptional({ maxLength: 2000 })
    @IsOptional()
    @IsString()
    @Length(8, 2000)
    apiKey?: string;

    @ApiPropertyOptional({ maxLength: 2000 })
    @IsOptional()
    @IsString()
    @Length(8, 2000)
    restrictedKey?: string;

    @ApiPropertyOptional({ maxLength: 2000, description: 'Not used: the authorisation goes through `connect_link`' })
    @IsOptional()
    @IsString()
    @Length(8, 2000)
    oauthCode?: string;
}

/** v5.2 API §3.16 `POST /v1/connections`. */
export class CreateConnectionDto {
    @ApiProperty({ enum: ConnectionProvider })
    @IsEnum(ConnectionProvider)
    provider!: ConnectionProvider;

    @ApiPropertyOptional({
        enum: ConnectionDirection,
        description: 'Fixed by the provider matrix; when sent it must match it, otherwise 400'
    })
    @IsOptional()
    @IsEnum(ConnectionDirection)
    direction?: ConnectionDirection;

    @ApiPropertyOptional({ maxLength: 100, description: 'Operator-facing label (not in the v5.2 contract)' })
    @IsOptional()
    @IsString()
    @MaxLength(100)
    name?: string;

    @ApiPropertyOptional({ type: ConnectionCredentialsDto, description: 'Write-only; required except for Zapier' })
    @IsOptional()
    @ValidateNested()
    @Type(() => ConnectionCredentialsDto)
    credentials?: ConnectionCredentialsDto;

    @ApiPropertyOptional({
        description:
            'Provider settings that are not secrets — e.g. environment, PayPal client_id, Borderless issuer and pop_code, Tango platform_name, Chargebee site / allowed_ips',
        type: 'object',
        additionalProperties: true
    })
    @IsOptional()
    @IsObject()
    config?: Record<string, unknown>;
}

/** v5.2 API §3.16 `POST /v1/connections/{id}/rotate`: the replacement credentials, any subset the provider takes. */
export class RotateConnectionDto {
    @ApiProperty({ type: ConnectionCredentialsDto })
    @ValidateNested()
    @Type(() => ConnectionCredentialsDto)
    credentials!: ConnectionCredentialsDto;
}

// ============================================================
// Responses
// ============================================================

/** What a caller with `campaigns:read` sees (v5.5 US1.5.10): which connections exist, nothing about how they are set up. */
export class ConnectionSummaryResponse {
    @ApiProperty()
    id!: string;

    @ApiProperty({ enum: ConnectionProvider })
    provider!: string;

    @ApiProperty({ enum: ConnectionPurpose })
    purpose!: string;

    @ApiProperty({ enum: ConnectionDirection })
    direction!: string;

    @ApiProperty({ enum: ConnectionStatus })
    status!: string;
}

export class ConnectionResponse extends ConnectionSummaryResponse {
    @ApiProperty()
    tenantId!: string;

    @ApiPropertyOptional()
    name?: string | null;

    @ApiPropertyOptional({
        description: 'Inbound and both only: where the provider sends its callbacks; absolute when INBOUND_PUBLIC_BASE_URL is set'
    })
    inboundUrl?: string;

    @ApiPropertyOptional({
        description: 'HubSpot, Salesforce and Tremendous, on create and rotate only: the page where the tenant authorises the connection'
    })
    connectLink?: string;

    @ApiPropertyOptional()
    connectLinkExpiresAt?: Date;

    @ApiPropertyOptional({ description: 'v5.7: OAuth Connections, on create and rotate only: the Nango connect session token' })
    sessionToken?: string;

    @ApiProperty({ type: 'object', additionalProperties: true })
    config!: Record<string, unknown>;

    @ApiPropertyOptional({ nullable: true })
    lastVerifiedAt?: Date | null;

    @ApiPropertyOptional({ nullable: true })
    lastSyncAt?: Date | null;

    @ApiPropertyOptional({ nullable: true, description: 'Set while a rotated signing secret is still honoured' })
    previousSecretValidUntil?: Date | null;

    @ApiProperty()
    createdAt!: Date;

    @ApiProperty()
    updatedAt!: Date;

    @ApiPropertyOptional({ nullable: true, description: 'Set when the connection is revoked' })
    revokedAt?: Date | null;
}

export const CONNECTION_TEST_ERROR_CODES = ['invalid_credentials', 'provider_unavailable', 'insufficient_scope', 'account_not_enabled'] as const;
export type ConnectionTestErrorCode = (typeof CONNECTION_TEST_ERROR_CODES)[number];

export class ConnectionTestError {
    @ApiProperty({ enum: CONNECTION_TEST_ERROR_CODES })
    code!: ConnectionTestErrorCode;

    @ApiProperty({ description: 'For the operator; never a credential' })
    message!: string;
}

/** `POST /v1/connections/{id}/test` (v5.5 US1.5.9): always `200`, a failed test is a result. */
export class ConnectionTestResponse {
    @ApiProperty()
    ok!: boolean;

    @ApiProperty()
    checkedAt!: Date;

    @ApiProperty({ type: () => ConnectionTestError, nullable: true })
    error!: ConnectionTestError | null;
}

/** `GET /v1/connections/{id}/lists` (v5.5 US1.5.11): one contact list of the tenant's CRM. */
export class CrmListResponse {
    @ApiProperty()
    id!: string;

    @ApiProperty()
    name!: string;

    @ApiProperty({ type: Number, nullable: true, description: 'Null when the CRM does not give it' })
    size!: number | null;
}

/** `POST /v1/connections/{id}/sync` (v5.5 US1.5.11). */
export class CrmSyncDto {
    @ApiProperty({ maxLength: 64 })
    @IsString()
    @Length(1, 64)
    listId!: string;

    @ApiProperty()
    @IsString()
    @Length(26, 26)
    campaignId!: string;

    /** v5.7 API §3.16: `{ "<crm_property>": "<attribute key>" }`, applied on every run of the standing sync. */
    @ApiPropertyOptional({ type: 'object', additionalProperties: { type: 'string' } })
    @IsOptional()
    @IsObject()
    attributeMapping?: Record<string, string>;

    /** Optional here so that leaving it out is the contract's `422 lawful_basis_required`, not a validation error. */
    @ApiProperty({ description: 'Must be true' })
    @IsOptional()
    @IsBoolean()
    lawfulBasisConfirmed?: boolean;
}

export class CrmSyncResponse {
    @ApiProperty({ description: 'Read the progress on the import record (`GET /v1/participant-imports`)' })
    importId!: string;
}

/**
 * What Event Ingestion caches to verify a provider callback: the inbound signing secret only — never an outbound
 * credential (v5.2 US1.5.4 AC1). The previous secret is present only while its 24 hours last.
 */
export class InternalConnectionDto {
    @ApiProperty()
    connectionId!: string;

    @ApiProperty()
    tenantId!: string;

    @ApiProperty({ enum: ConnectionProvider })
    provider!: string;

    @ApiProperty({ enum: ConnectionDirection })
    direction!: string;

    @ApiProperty({ enum: ConnectionStatus })
    status!: string;

    @ApiProperty({ nullable: true, description: 'Decrypted inbound signing secret' })
    signingSecret!: string | null;

    @ApiProperty({ nullable: true, description: 'The rotated-out secret, while it is still honoured' })
    previousSigningSecret!: string | null;

    @ApiProperty({ nullable: true })
    previousSecretValidUntil!: Date | null;

    @ApiProperty({ type: [String], description: 'The secrets of the webhooks created on single forms or lists; any of them may sign' })
    sourceSigningSecrets!: string[];

    @ApiProperty({ type: 'object', additionalProperties: true })
    config!: Record<string, unknown>;
}

/** `GET /internal/connections/{id}/credential` (v5.2 API §3.16): one call's worth of the outbound credential. */
export class InternalConnectionCredentialDto {
    @ApiProperty()
    connectionId!: string;

    @ApiProperty()
    tenantId!: string;

    @ApiProperty({ enum: ConnectionProvider })
    provider!: string;

    @ApiProperty({ enum: ConnectionDirection })
    direction!: string;

    @ApiProperty({ enum: ConnectionStatus })
    status!: string;

    @ApiProperty({
        description: 'The outbound credential as `api_key`: the stored key, or the current OAuth access token',
        type: 'object',
        additionalProperties: true
    })
    credentials!: OutboundCredentials;

    @ApiProperty({ type: 'object', additionalProperties: true })
    config!: Record<string, unknown>;
}

/** `POST /internal/connections/{id}/verified`. */
export class ConnectionVerifiedDto {
    @ApiPropertyOptional({ maxLength: 255, description: 'CRM connections: the id Nango gave the authorisation that was just completed' })
    @IsOptional()
    @IsString()
    @Length(1, 255)
    nangoConnectionId?: string;

    @ApiPropertyOptional({ maxLength: 255, description: 'Survey tools: the form whose first signed response was just received' })
    @IsOptional()
    @IsString()
    @Length(1, 255)
    sourceId?: string;
}

/** `PUT /internal/connections/{id}/sources/{sourceId}`. */
export class PrepareConnectionSourceDto {
    @ApiProperty({ description: "The campaign's tenant: a connection of another one is answered 404" })
    @IsString()
    @Length(26, 26)
    tenantId!: string;
}

/** The form or list a campaign names, as its go-live checks and its survey link need it (v5.7 API §3.2, §4.7). */
export class InternalConnectionSourceDto {
    @ApiProperty()
    connectionId!: string;

    @ApiProperty()
    sourceId!: string;

    @ApiProperty({ description: 'False when the provider has no such form or list, or the form has no public address' })
    available!: boolean;

    @ApiProperty({ type: String, nullable: true, description: "Survey tools: the form's address, ending where the signed reference is appended" })
    surveyLink!: string | null;

    @ApiProperty({ type: Boolean, nullable: true, description: 'Mailchimp only; null where the platform does not tell' })
    doubleOptIn!: boolean | null;

    @ApiProperty({ type: String, format: 'date-time', nullable: true })
    firstReceivedAt!: string | null;
}

/** What a service reports when an outbound job on a connection failed (US1.5.2 AC3). */
export class ConnectionSyncFailureDto {
    @ApiProperty({ description: 'The failed job: a CRM delivery, a payout batch, …', maxLength: 64 })
    @IsString()
    @IsNotEmpty()
    @MaxLength(64)
    jobId!: string;

    @ApiProperty({ description: 'Why it failed; never a credential (the connection credentials quoted in it are removed)', maxLength: 1000 })
    @IsString()
    @IsNotEmpty()
    @MaxLength(1000)
    reason!: string;
}

/** `POST /internal/connections/{id}/verified`: what Event Ingestion learns back. */
export class InternalConnectionVerifiedDto {
    @ApiProperty()
    connectionId!: string;

    @ApiProperty({ enum: ConnectionStatus })
    status!: string;
}

/** The key `/t/o` and `/t/c` tokens are signed and verified with (Architecture §2.1). */
export class TrackingTokenKeyDto {
    @ApiProperty({ description: '32 bytes as 64 hex characters' })
    key!: string;
}

// ============================================================
// Mapper
// ============================================================

export const toConnectionSummary = ({ id, provider, purpose, direction, status }: ConnectionProps): ConnectionSummaryResponse => ({
    id,
    provider,
    purpose,
    direction,
    status
});

/** Explicit field list: no secret or credential column is ever part of a response. */
export function toConnectionResponse(entity: ConnectionProps): ConnectionResponse {
    const { nangoConnectionId: _internal, ...config } = (entity.config ?? {}) as Record<string, unknown>;
    return Object.assign(new ConnectionResponse(), {
        id: entity.id,
        tenantId: entity.tenantId,
        provider: entity.provider,
        purpose: entity.purpose,
        direction: entity.direction,
        status: entity.status,
        name: entity.name ?? null,
        ...(receivesCallbacks(entity.direction) ? { inboundUrl: receiverPath(entity.provider, entity.id) } : {}),
        config,
        lastVerifiedAt: entity.lastVerifiedAt ?? null,
        lastSyncAt: entity.lastSyncAt ?? null,
        previousSecretValidUntil: entity.previousSecretValidUntil ?? null,
        createdAt: entity.createdAt,
        updatedAt: entity.updatedAt,
        revokedAt: entity.revokedAt ?? null
    });
}

/** API §6.5 — the path Event Ingestion hosts, not this service. */
export const receiverPath = (provider: string, connectionId: string): string => `/inbound/${provider}/${connectionId}`;

/** Absolute when the public base URL is configured (US1.5.1 F4). */
export const receiverUrl = (publicBaseUrl: string | null | undefined, provider: string, connectionId: string): string =>
    `${(publicBaseUrl ?? '').replace(/\/+$/, '')}${receiverPath(provider, connectionId)}`;

// ============================================================
// Domain Events (v5.2 Event Model §5.11: connection.created · verified · rotated · revoked; credentials never travel)
// ============================================================

interface ConnectionFacts {
    connectionId: string;
    provider: string;
    direction: string;
    status: string;
}

export class ConnectionCreatedEvent extends BaseDomainEvent {
    readonly eventType = 'connection.created' as const;

    constructor(
        public readonly aggregateId: string,
        public readonly tenantId: string,
        public readonly payload: ConnectionFacts & { createdBy: string },
        public readonly userId?: string
    ) {
        super();
    }
}

/** The connection turned active: its first verified callback (`source: callback`) or a successful test (`test`). */
export class ConnectionVerifiedEvent extends BaseDomainEvent {
    readonly eventType = 'connection.verified' as const;

    constructor(
        public readonly aggregateId: string,
        public readonly tenantId: string,
        public readonly payload: ConnectionFacts & { verifiedAt: Date; source: 'callback' | 'test' },
        public readonly userId?: string
    ) {
        super();
    }
}

/** `oldSecretValidUntil` is null when only the outbound credential changed (there is no old signing secret to honour). */
export class ConnectionRotatedEvent extends BaseDomainEvent {
    readonly eventType = 'connection.rotated' as const;

    constructor(
        public readonly aggregateId: string,
        public readonly tenantId: string,
        public readonly payload: ConnectionFacts & { rotatedAt: Date; oldSecretValidUntil: Date | null; rotatedBy: string },
        public readonly userId?: string
    ) {
        super();
    }
}

export class ConnectionRevokedEvent extends BaseDomainEvent {
    readonly eventType = 'connection.revoked' as const;

    constructor(
        public readonly aggregateId: string,
        public readonly tenantId: string,
        public readonly payload: ConnectionFacts & { revokedBy: string },
        public readonly userId?: string
    ) {
        super();
    }
}

/**
 * An outbound job on the connection failed (v5.2 Event Model §5.11 `connection.sync_failed`, US1.5.2 AC3): the job that
 * failed and why — the reason as reported by the service that ran it, with any of the connection's credentials removed.
 */
export class ConnectionSyncFailedEvent extends BaseDomainEvent {
    readonly eventType = 'connection.sync_failed' as const;

    constructor(
        public readonly aggregateId: string,
        public readonly tenantId: string,
        public readonly payload: ConnectionFacts & { jobId: string; reason: string },
        /** `service:{client_id}` of the reporter. */
        public readonly userId?: string
    ) {
        super();
    }
}

/** In-process only: each `GET /internal/connections/{id}/credential` call is an audit row (v5.2 US1.5.4 AC2). */
export class ConnectionCredentialReadEvent extends BaseDomainEvent {
    readonly eventType = 'connection.credential_read' as const;

    constructor(
        public readonly aggregateId: string,
        public readonly tenantId: string,
        /** `service:{client_id}` of the caller. */
        public readonly userId: string
    ) {
        super();
    }
}

export const ConnectionEvents = {
    CREATED: 'connection.created',
    VERIFIED: 'connection.verified',
    ROTATED: 'connection.rotated',
    REVOKED: 'connection.revoked',
    SYNC_FAILED: 'connection.sync_failed',
    CREDENTIAL_READ: 'connection.credential_read'
} as const;

/**
 * US1.5.3 F2 — the revocation marker, a contract with Event Ingestion (event-svc `ConnectionCacheService`).
 * Written by tenant-service when a connection is revoked, in the Redis both services share and outside either
 * service's key prefix, so Ingestion refuses a connection it still holds in its cache at once instead of after
 * its cache TTL (300 s by default). Revocation is permanent, so the marker only has to outlive that cache entry.
 */
export const revokedConnectionMarkerKey = (connectionId: string): string => `connection-revoked:${connectionId}`;
export const REVOKED_CONNECTION_MARKER_TTL_SECONDS = 3600;

/** v5.7 API §3.16 `POST /v1/connections/connect-session`: an OAuth Connection is created by signing in to the provider. */
export class ConnectSessionDto {
    @ApiProperty({ enum: ConnectionProvider })
    @IsEnum(ConnectionProvider)
    provider!: ConnectionProvider;
}

export class ConnectSessionResponse {
    @ApiProperty()
    sessionToken!: string;

    @ApiProperty()
    expiresAt!: Date;

    @ApiProperty({ description: 'The Connection the session authorises, pending until the provider approves' })
    connectionId!: string;
}
