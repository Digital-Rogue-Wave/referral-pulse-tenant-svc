import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { ArrayMaxSize, IsArray, IsString, IsOptional, IsDateString, IsEnum, IsIn, Matches } from 'class-validator';

import { ListQueryDto } from '@common/http-contract/cursor-page';

import { BaseResponseMapper } from '@common/helper';
import { BaseDomainEvent } from '@domains/common/events';

// ============================================================
// Enums
// ============================================================

// Per referralai_event_model_v2.1.md §4.12 / referralai_db_tables_per_service.md
export enum ApiKeyType {
    SECRET = 'secret',
    PUBLISHABLE = 'publishable'
}

/** What a key's value starts with, by type (API §2). */
export const API_KEY_PREFIX: Readonly<Record<ApiKeyType, string>> = {
    [ApiKeyType.SECRET]: 'rai_live_',
    [ApiKeyType.PUBLISHABLE]: 'rai_pub_'
};

// ============================================================
// Props (shape of the Prisma model)
// ============================================================

export interface ApiKeyProps {
    id: string;
    tenantId: string;
    label: string;
    keyHash: string;
    keyPrefix: string;
    keyType: string;
    createdBy: string;
    lastUsedAt?: Date | null;
    expiresAt?: Date | null;
    revokedAt?: Date | null;
    revokedBy?: string | null;
    revocationReason?: string | null;
    firstLoadedAt?: Date | null;
    origins?: unknown;
    allowedOrigins?: unknown;
    createdAt: Date;
    updatedAt: Date;
    deletedAt?: Date | null;
}

/**
 * A browser origin as the `Origin` header sends it: host and optional port — no path, query or fragment. v5.7 API §3.1:
 * https only, no wildcard.
 */
export const ORIGIN_PATTERN = /^https:\/\/[^/\s?#*]+$/;
/** v5.7 API §3.1: at most 20 allowed origins per publishable key. */
export const MAX_ALLOWED_ORIGINS = 20;
const ORIGIN_MESSAGE = 'each allowed origin is https, a host and an optional port, e.g. https://www.acme.com';

// ============================================================
// DTOs
// ============================================================

export class CreateApiKeyDto {
    @ApiProperty()
    @IsString()
    label!: string;

    @ApiPropertyOptional({ enum: ApiKeyType, default: ApiKeyType.SECRET })
    @IsOptional()
    @IsEnum(ApiKeyType)
    type?: ApiKeyType;

    /** The name of `type` before v5.5, read until the dashboard sends `type`. */
    @ApiPropertyOptional({ enum: ApiKeyType, deprecated: true })
    @IsOptional()
    @IsEnum(ApiKeyType)
    keyType?: ApiKeyType;

    @ApiPropertyOptional({ description: 'ISO 8601 expiry timestamp; omit for a non-expiring key' })
    @IsOptional()
    @IsDateString()
    expiresAt?: string;

    /** v5.7 API §3.1: set at creation, publishable key only (`422 origins_not_applicable` on a secret key). */
    @ApiPropertyOptional({ type: [String], example: ['https://www.acme.com'] })
    @IsOptional()
    @IsArray()
    @ArrayMaxSize(MAX_ALLOWED_ORIGINS)
    @Matches(ORIGIN_PATTERN, { each: true, message: ORIGIN_MESSAGE })
    allowedOrigins?: string[];
}

export class UpdateApiKeyDto {
    @ApiPropertyOptional()
    @IsOptional()
    @IsString()
    label?: string;

    /**
     * v5.3 Architecture §8 / DB Model §3: a publishable key accepts browser calls only from these origins (the CORS
     * allowlist set in Settings). `null` clears it; a secret key takes none — it is refused from any browser origin.
     */
    @ApiPropertyOptional({ type: [String], nullable: true, example: ['https://www.acme.com'] })
    @IsOptional()
    @IsArray()
    @ArrayMaxSize(MAX_ALLOWED_ORIGINS)
    @Matches(ORIGIN_PATTERN, { each: true, message: ORIGIN_MESSAGE })
    allowedOrigins?: string[] | null;
}

/** Optional reason recorded on revocation and carried on `api_key.revoked`. */
/** Which keys `GET /v1/api-keys` lists: all of them by default — a revoked key stays listed (v5.5 US1.4.5). */
export const API_KEY_LIST_STATUSES = ['active', 'revoked', 'all'] as const;
export type ApiKeyListStatus = (typeof API_KEY_LIST_STATUSES)[number];

export class ApiKeyListQueryDto extends ListQueryDto {
    @ApiPropertyOptional({ enum: API_KEY_LIST_STATUSES, default: 'all' })
    @IsOptional()
    @IsIn(API_KEY_LIST_STATUSES)
    status?: ApiKeyListStatus;
}

export class RevokeApiKeyQueryDto {
    @ApiPropertyOptional({ maxLength: 500 })
    @IsOptional()
    @IsString()
    reason?: string;
}

// ============================================================
// Responses
// ============================================================

export class ApiKeyResponse {
    @ApiProperty()
    id!: string;

    @ApiProperty()
    tenantId!: string;

    @ApiProperty()
    label!: string;

    @ApiProperty({ enum: ApiKeyType })
    type!: string;

    @ApiProperty({ example: 'rai_live_', description: 'What every key of this type starts with' })
    prefix!: string;

    @ApiProperty({ example: 'x7Qa', description: 'The last four characters of the value, the only part ever shown again' })
    last4!: string;

    @ApiProperty({ enum: ['active', 'revoked'] })
    status!: 'active' | 'revoked';

    @ApiProperty({ deprecated: true, description: 'The name of `last4` before v5.5' })
    keyPrefix!: string;

    @ApiProperty({ enum: ApiKeyType, deprecated: true, description: 'The name of `type` before v5.5' })
    keyType!: string;

    @ApiProperty()
    createdBy!: string;

    @ApiPropertyOptional()
    lastUsedAt?: Date | null;

    @ApiPropertyOptional()
    expiresAt?: Date | null;

    @ApiPropertyOptional({ description: 'Set when the key is revoked (null = active)' })
    revokedAt?: Date | null;

    @ApiPropertyOptional({ description: 'Who revoked the key' })
    revokedBy?: string | null;

    @ApiPropertyOptional({ description: 'Why the key was revoked, as given at revocation' })
    revocationReason?: string | null;

    @ApiPropertyOptional({ description: 'v5.3: when the SDK first called under this publishable key (the widget status)' })
    firstLoadedAt?: Date | null;

    @ApiPropertyOptional({ type: [String], nullable: true, description: 'v5.3: the origins the SDK was observed on' })
    origins?: string[] | null;

    @ApiPropertyOptional({ type: [String], nullable: true, description: 'v5.3: the origins browser calls are accepted from' })
    allowedOrigins?: string[] | null;

    @ApiProperty()
    createdAt!: Date;

    @ApiProperty()
    updatedAt!: Date;

    @ApiPropertyOptional()
    deletedAt?: Date | null;
}

export class ApiKeyWithRawKeyResponse extends ApiKeyResponse {
    @ApiProperty({ description: 'The full value, in this response only' })
    key!: string;

    @ApiProperty({ deprecated: true, description: 'The name of `key` before v5.5' })
    rawKey!: string;
}

// ============================================================
// Mapper
// ============================================================

class ApiKeyResponseMapper extends BaseResponseMapper<ApiKeyProps, ApiKeyResponse> {
    constructor() {
        super(ApiKeyResponse);
    }

    /** Explicit field list: the key hash is never part of a response. */
    override toResponse(entity: ApiKeyProps): ApiKeyResponse {
        return Object.assign(new ApiKeyResponse(), {
            id: entity.id,
            tenantId: entity.tenantId,
            label: entity.label,
            type: entity.keyType,
            prefix: API_KEY_PREFIX[entity.keyType as ApiKeyType],
            last4: entity.keyPrefix,
            status: entity.revokedAt ? 'revoked' : 'active',
            keyPrefix: entity.keyPrefix,
            keyType: entity.keyType,
            createdBy: entity.createdBy,
            lastUsedAt: entity.lastUsedAt ?? null,
            expiresAt: entity.expiresAt ?? null,
            revokedAt: entity.revokedAt ?? null,
            revokedBy: entity.revokedBy ?? null,
            revocationReason: entity.revocationReason ?? null,
            firstLoadedAt: entity.firstLoadedAt ?? null,
            origins: originList(entity.origins),
            allowedOrigins: originList(entity.allowedOrigins),
            createdAt: entity.createdAt,
            updatedAt: entity.updatedAt,
            deletedAt: entity.deletedAt ?? null
        });
    }

    toResponseWithRawKey(entity: ApiKeyProps, rawKey: string): ApiKeyWithRawKeyResponse {
        const base = this.toResponse(entity);
        return Object.assign(new ApiKeyWithRawKeyResponse(), base, { key: rawKey, rawKey });
    }
}

export const apiKeyResponseMapper = new ApiKeyResponseMapper();

/** A jsonb origin list as stored; anything else (null, a malformed value) reads as none. */
export function originList(value: unknown): string[] | null {
    return Array.isArray(value) ? value.filter((origin): origin is string => typeof origin === 'string') : null;
}

// ============================================================
// Domain Events
// ============================================================

export class ApiKeyCreatedEvent extends BaseDomainEvent {
    readonly eventType = 'api-key.created' as const;

    constructor(
        public readonly aggregateId: string,
        public readonly tenantId: string,
        public readonly payload: {
            apiKeyId: string;
            tenantId: string;
            label: string;
            keyPrefix: string;
            keyType: string;
            createdBy: string;
            createdAt: Date;
        },
        public readonly userId?: string
    ) {
        super();
    }
}

export class ApiKeyUpdatedEvent extends BaseDomainEvent {
    readonly eventType = 'api-key.updated' as const;

    constructor(
        public readonly aggregateId: string,
        public readonly tenantId: string,
        public readonly payload: {
            apiKeyId: string;
            tenantId: string;
            changes: Record<string, { from: unknown; to: unknown }>;
            updatedBy: string;
            updatedAt: Date;
        },
        public readonly userId?: string
    ) {
        super();
    }
}

export class ApiKeyDeletedEvent extends BaseDomainEvent {
    readonly eventType = 'api-key.deleted' as const;

    constructor(
        public readonly aggregateId: string,
        public readonly tenantId: string,
        public readonly payload: {
            apiKeyId: string;
            tenantId: string;
            keyLabel: string;
            keyPrefix: string;
            keyType: string;
            deletedBy: string;
            deletedAt: Date;
            reason: string | null;
        },
        public readonly userId?: string
    ) {
        super();
    }
}

/** A key's secret was replaced; downstream caches must drop the old one (event `api_key.rotated`). */
export class ApiKeyRotatedEvent extends BaseDomainEvent {
    readonly eventType = 'api-key.rotated' as const;

    constructor(
        public readonly aggregateId: string,
        public readonly tenantId: string,
        public readonly payload: { apiKeyId: string; keyType: string; oldKeyPrefix: string; newKeyPrefix: string; rotatedBy: string },
        public readonly userId?: string
    ) {
        super();
    }
}

export const ApiKeyEvents = {
    CREATED: 'api-key.created',
    UPDATED: 'api-key.updated',
    DELETED: 'api-key.deleted',
    ROTATED: 'api-key.rotated'
} as const;
