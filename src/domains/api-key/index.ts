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

/** A browser origin as the `Origin` header sends it: scheme, host and optional port — no path, query or fragment. */
export const ORIGIN_PATTERN = /^https?:\/\/[^/\s?#]+$/;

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
    keyType?: ApiKeyType;

    @ApiPropertyOptional({ description: 'ISO 8601 expiry timestamp; omit for a non-expiring key' })
    @IsOptional()
    @IsDateString()
    expiresAt?: string;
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
    @ArrayMaxSize(50)
    @Matches(ORIGIN_PATTERN, { each: true, message: 'each allowed origin is a scheme and host, e.g. https://www.acme.com' })
    allowedOrigins?: string[] | null;
}

/** Optional reason recorded on revocation and carried on `api_key.revoked`. */
/** Which keys `GET /v1/api-keys` lists: live ones by default, revoked ones on request (E1 decision D6). */
export const API_KEY_LIST_STATUSES = ['active', 'revoked', 'all'] as const;
export type ApiKeyListStatus = (typeof API_KEY_LIST_STATUSES)[number];

export class ApiKeyListQueryDto extends ListQueryDto {
    @ApiPropertyOptional({ enum: API_KEY_LIST_STATUSES, default: 'active' })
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

    @ApiProperty()
    keyPrefix!: string;

    @ApiProperty({ enum: ApiKeyType })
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
    @ApiProperty({ description: 'Raw API key — shown only once at creation' })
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
        return Object.assign(new ApiKeyWithRawKeyResponse(), base, { rawKey });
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
