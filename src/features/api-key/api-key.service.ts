import { HttpStatus, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma-gen/generated/client';
import { createHash, createHmac, randomBytes } from 'crypto';
import { isDeepStrictEqual } from 'util';

import { DatabaseService } from '@app/database/database.service';
import { PrivilegedDatabaseService } from '@app/database/privileged-database.service';
import { TenantAwareService } from '@common/tenant-aware/tenant-aware.service';
import { TransactionEventEmitterService } from '@common/events/transaction-event-emitter.service';
import { AppLoggerService } from '@common/logging/app-logger.service';
import { BaseException } from '@common/exceptions/base.exceptions';
import { RedisService } from '@common/redis/redis.service';
import { cursorPage, CursorPage, ListQueryDto } from '@common/http-contract/cursor-page';

import type { AllConfigType } from '@config/config.type';

import {
    API_KEY_PREFIX,
    ApiKeyProps,
    CreateApiKeyDto,
    UpdateApiKeyDto,
    ApiKeyResponse,
    ApiKeyWithRawKeyResponse,
    apiKeyResponseMapper,
    ApiKeyCreatedEvent,
    ApiKeyUpdatedEvent,
    ApiKeyDeletedEvent,
    ApiKeyRotatedEvent,
    ApiKeyType,
    ApiKeyListQueryDto,
    originList
} from '@domains/api-key';

/** v5.2 DB Model §3 Redis `apikey:{key_hash}` — 300 s, dropped on revoke and rotate. */
const KEY_CACHE_TTL_SECONDS = 300;
/** `last_used_at` is written at most this often per key, instead of on every request. */
const LAST_USED_WRITE_INTERVAL_SECONDS = 60;
/** A new key's 4-char display suffix must be unique in the tenant; a clash is regenerated. */
const MAX_GENERATION_ATTEMPTS = 5;

/** What the gateway needs to know about a presented key. */
export interface ResolvedApiKey {
    id: string;
    tenantId: string;
    keyType: string;
    /** v5.3 Architecture §8: the origins a publishable key accepts browser calls from (null: none set). */
    allowedOrigins: string[] | null;
}

/** v5.3 Event Model `sdk.script_loaded`: the SDK called under a publishable key, from these origins. */
export interface ScriptLoadedSignal {
    tenantId: string;
    publishableKeyId: string;
    origins: string[];
    firstLoadedAt: Date;
}

/**
 * API keys for ingestion and the SDK (API Contract §2 — keys never reach configuration endpoints).
 *
 * The stored hash is the SHA-256 of the full key (v5.2 DB Model §3): a 256-bit random key needs no slow hash, and a
 * deterministic hash makes validation a single indexed lookup — here and in Event Ingestion's edge copy — with a cache
 * that revocation can clear. The raw key is returned once, at creation or rotation, and never stored.
 *
 * Keys issued before v5.2 were stored as HMAC-SHA256 with `API_KEY_HASH_PEPPER`. Since the raw key is never kept, such
 * a row is moved to SHA-256 the first time its key is presented; until then the peppered hash finds it.
 */
@Injectable()
export class ApiKeyService {
    /** Only to find keys issued before v5.2 (see the class comment). */
    private readonly legacyPepper: string;

    constructor(
        private readonly prisma: DatabaseService,
        private readonly privileged: PrivilegedDatabaseService,
        private readonly tenantAware: TenantAwareService,
        private readonly txEventEmitter: TransactionEventEmitterService,
        private readonly redis: RedisService,
        private readonly logger: AppLoggerService,
        configService: ConfigService<AllConfigType>
    ) {
        this.logger.setContext(ApiKeyService.name);
        this.legacyPepper = configService.getOrThrow('tokenIssuer.apiKeyHashPepper', { infer: true });
    }

    /** Tenant-scoped ApiKey delegate */
    private get apiKey() {
        return this.tenantAware.forModel(this.prisma.apiKey);
    }

    /** Issues a new key; the raw key is in the response and nowhere else. */
    async create(userId: string, dto: CreateApiKeyDto): Promise<ApiKeyWithRawKeyResponse> {
        const keyType = dto.type ?? dto.keyType ?? ApiKeyType.SECRET;
        assertOriginsApplicable(keyType, dto.allowedOrigins);
        const tenantId = this.tenantAware.getRequiredTenantId();
        // The key row and its `api_key.created` outbox row commit together.
        const { saved, rawKey } = await this.withFreshKey(keyType, (secret) =>
            this.prisma.$transaction(async (tx) => {
                const created = (await tx.apiKey.create({
                    data: {
                        tenantId,
                        label: dto.label,
                        ...secret,
                        keyType,
                        createdBy: userId,
                        expiresAt: dto.expiresAt ?? null,
                        ...(dto.allowedOrigins && { allowedOrigins: dto.allowedOrigins })
                    }
                })) as ApiKeyProps;
                this.txEventEmitter.emitAfterCommit(
                    'api-key.created',
                    new ApiKeyCreatedEvent(
                        created.id,
                        created.tenantId,
                        {
                            apiKeyId: created.id,
                            tenantId: created.tenantId,
                            label: created.label,
                            keyPrefix: created.keyPrefix,
                            keyType: created.keyType,
                            createdBy: userId,
                            createdAt: created.createdAt
                        },
                        userId
                    )
                );
                return created;
            })
        );

        this.logger.log('API key created', { apiKeyId: saved.id, keyType });
        return apiKeyResponseMapper.toResponseWithRawKey(saved, rawKey);
    }

    /** Every key, revoked ones included (v5.5 US1.4.5); `status` narrows the list. */
    async findAll(query: ApiKeyListQueryDto): Promise<CursorPage<ApiKeyResponse>> {
        const { status = 'all', ...page } = query;
        const revoked = { active: { revokedAt: null }, revoked: { revokedAt: { not: null } }, all: {} }[status];
        return cursorPage(this.prisma.apiKey, this.tenantAware.withTenantFilter({ deletedAt: null, ...revoked }), page, (row) =>
            apiKeyResponseMapper.toResponse(row as ApiKeyProps)
        );
    }

    /** Answers for revoked keys too: a revocation is the key's soft delete, not its disappearance. */
    async findById(id: string): Promise<ApiKeyResponse> {
        return apiKeyResponseMapper.toResponse(await this.findLive(id));
    }

    /** Renames a key. */
    async update(id: string, userId: string, dto: UpdateApiKeyDto): Promise<ApiKeyResponse> {
        const existing = await this.findActive(id);
        assertOriginsApplicable(existing.keyType, dto.allowedOrigins);
        const changes = keyChanges(existing, dto);
        // In a transaction, so the audit row commits with the change (US1.9.1 F8).
        const response = await this.prisma.$transaction(async (tx) => {
            const updated = (await tx.apiKey.update({ where: { id }, data: keyUpdate(dto) })) as ApiKeyProps;
            this.emitUpdated(updated, userId, changes);
            return apiKeyResponseMapper.toResponse(updated);
        });
        if (changes.allowedOrigins) {
            // The gateway reads allowed origins from the cached resolution: drop it so the next call sees the new list.
            await this.forget(existing);
        }
        return response;
    }

    /**
     * v5.3 Event Model `sdk.script_loaded`: the first time the SDK calls under a publishable key (and whenever its
     * origins change) Event Ingestion says so. The key keeps its first load and the origins seen — the widget status,
     * never a gate. A signal for an unknown, revoked or secret key changes nothing.
     */
    async recordScriptLoaded(signal: ScriptLoadedSignal): Promise<boolean> {
        const key = await this.privileged.apiKey.findFirst({
            where: { id: signal.publishableKeyId, tenantId: signal.tenantId, keyType: ApiKeyType.PUBLISHABLE, revokedAt: null, deletedAt: null },
            select: { id: true, firstLoadedAt: true }
        });
        if (!key) {
            return false;
        }
        await this.privileged.apiKey.update({
            where: { id: key.id },
            data: { firstLoadedAt: key.firstLoadedAt ?? signal.firstLoadedAt, origins: signal.origins }
        });
        return true;
    }

    private emitUpdated(updated: ApiKeyProps, userId: string, changes: Record<string, { from: unknown; to: unknown }>): void {
        if (Object.keys(changes).length === 0) {
            return;
        }
        const event = new ApiKeyUpdatedEvent(
            updated.id,
            updated.tenantId,
            { apiKeyId: updated.id, tenantId: updated.tenantId, changes, updatedBy: userId, updatedAt: updated.updatedAt },
            userId
        );
        this.txEventEmitter.emitAfterCommit('api-key.updated', event);
    }

    /**
     * Replaces the key's secret (same id, label and type). The old secret stops working immediately —
     * its cache entry is dropped — and `api_key.rotated` tells downstream caches to drop it too.
     */
    async rotate(id: string, userId: string): Promise<ApiKeyWithRawKeyResponse> {
        const existing = await this.findActive(id);

        const { saved, rawKey } = await this.withFreshKey(existing.keyType as ApiKeyType, (secret) =>
            this.prisma.$transaction(async (tx) => {
                const rotated = (await tx.apiKey.update({ where: { id }, data: { ...secret, lastUsedAt: null } })) as ApiKeyProps;
                this.txEventEmitter.emitAfterCommit(
                    'api-key.rotated',
                    new ApiKeyRotatedEvent(
                        id,
                        rotated.tenantId,
                        {
                            apiKeyId: id,
                            keyType: rotated.keyType,
                            oldKeyPrefix: existing.keyPrefix,
                            newKeyPrefix: rotated.keyPrefix,
                            rotatedBy: userId
                        },
                        userId
                    )
                );
                return rotated;
            })
        );
        await this.forget(existing);
        this.logger.log('API key rotated', { apiKeyId: id });
        return apiKeyResponseMapper.toResponseWithRawKey(saved, rawKey);
    }

    /**
     * Revokes a key — immediate and irreversible (API §2); the reason travels on `api_key.revoked`. The row
     * stays, with who and why, as the key's soft delete (E1 decision D6); a second revocation is a 409.
     */
    async delete(id: string, userId: string, reason?: string): Promise<void> {
        const existing = await this.findActive(id);
        const revokedAt = new Date();
        await this.prisma.$transaction(async (tx) => {
            await tx.apiKey.update({ where: { id }, data: { revokedAt, revokedBy: userId, revocationReason: reason ?? null } });
            this.txEventEmitter.emitAfterCommit(
                'api-key.deleted',
                new ApiKeyDeletedEvent(
                    id,
                    existing.tenantId,
                    {
                        apiKeyId: id,
                        tenantId: existing.tenantId,
                        keyLabel: existing.label,
                        keyPrefix: existing.keyPrefix,
                        keyType: existing.keyType,
                        deletedBy: userId,
                        deletedAt: revokedAt,
                        reason: reason ?? null
                    },
                    userId
                )
            );
        });
        await this.forget(existing);
        this.logger.log('API key revoked', { apiKeyId: id });
    }

    /**
     * Resolves a presented raw key (the gateway's API-key path). Returns null for an unknown, revoked or
     * expired key. Cached per DB Model §3; revocation and rotation delete the cache entry.
     */
    async validateKey(rawKey: string): Promise<ResolvedApiKey | null> {
        const keyHash = this.hash(rawKey);
        const cacheKey = this.cacheKey(keyHash);
        const cached = await this.redis.get<ResolvedApiKey & { expiresAt: string | null }>(cacheKey, { tenantScoped: false });
        const resolved = cached ?? (await this.loadActive(rawKey, keyHash, cacheKey));
        if (!resolved || (resolved.expiresAt && new Date(resolved.expiresAt).getTime() <= Date.now())) {
            return null;
        }

        await this.touch(resolved.id);
        return { id: resolved.id, tenantId: resolved.tenantId, keyType: resolved.keyType, allowedOrigins: resolved.allowedOrigins ?? null };
    }

    private async loadActive(rawKey: string, keyHash: string, cacheKey: string): Promise<(ResolvedApiKey & { expiresAt: string | null }) | null> {
        const row = (await this.findByHash(keyHash)) ?? (await this.upgradeLegacy(rawKey, keyHash));
        if (!row || row.revokedAt || row.deletedAt) {
            return null;
        }
        const resolved = {
            id: row.id,
            tenantId: row.tenantId,
            keyType: row.keyType,
            allowedOrigins: originList(row.allowedOrigins),
            expiresAt: row.expiresAt?.toISOString() ?? null
        };
        await this.redis.set(cacheKey, resolved, { tenantScoped: false, ttl: KEY_CACHE_TTL_SECONDS });
        return resolved;
    }

    private findByHash(keyHash: string) {
        // Privileged read: the key is what tells us the tenant (v5.2 DB Model §0.8).
        return this.privileged.apiKey.findUnique({
            where: { keyHash },
            select: { id: true, tenantId: true, keyType: true, allowedOrigins: true, expiresAt: true, revokedAt: true, deletedAt: true }
        });
    }

    /** A key issued before v5.2: found by its peppered hash and, if still live, moved to the SHA-256 one. */
    private async upgradeLegacy(rawKey: string, keyHash: string) {
        const row = await this.findByHash(this.legacyHash(rawKey));
        if (row && !row.revokedAt && !row.deletedAt) {
            await this.privileged.apiKey.update({ where: { id: row.id }, data: { keyHash } });
            this.logger.log('API key hash moved to SHA-256', { apiKeyId: row.id });
        }
        return row;
    }

    /** `last_used_at` at most once a minute per key — validation runs on every ingestion request. */
    private async touch(id: string): Promise<void> {
        const due = await this.redis.setNx(`apikey:last-used:${id}`, '1', LAST_USED_WRITE_INTERVAL_SECONDS);
        if (due) {
            await this.privileged.apiKey.update({ where: { id }, data: { lastUsedAt: new Date() } }).catch((error: unknown) => {
                this.logger.warn('Could not record API key use', { apiKeyId: id, reason: error instanceof Error ? error.message : 'unknown' });
            });
        }
    }

    private async forget(key: ApiKeyProps): Promise<void> {
        // Only a SHA-256 row is ever cached: a legacy row is upgraded before its first cache write.
        await this.redis.del(this.cacheKey(key.keyHash), false);
    }

    /** A key that can still be changed: not revoked (a revoked key answers 409, it still exists). */
    private async findActive(id: string): Promise<ApiKeyProps> {
        const key = await this.findLive(id);
        if (key.revokedAt) {
            throw new BaseException('state_conflict', 'This API key is revoked; a revoked key cannot be changed', HttpStatus.CONFLICT);
        }
        return key;
    }

    private async findLive(id: string): Promise<ApiKeyProps> {
        const key = (await this.apiKey.findFirst({ where: { id, deletedAt: null } })) as ApiKeyProps | null;
        if (!key) {
            throw new BaseException('resource_not_found', `API key ${id} not found`, HttpStatus.NOT_FOUND);
        }
        return key;
    }

    /** Generates a key and persists it, regenerating on the (rare) 4-char display-suffix clash in the tenant. */
    private async withFreshKey(
        keyType: ApiKeyType,
        persist: (secret: { keyHash: string; keyPrefix: string }) => Promise<ApiKeyProps>
    ): Promise<{ saved: ApiKeyProps; rawKey: string }> {
        for (let attempt = 1; ; attempt++) {
            const rawKey = `${API_KEY_PREFIX[keyType]}${randomBytes(32).toString('base64url')}`;
            try {
                const saved = await persist({ keyHash: this.hash(rawKey), keyPrefix: rawKey.slice(-4) });
                return { saved, rawKey };
            } catch (error) {
                const clash = error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';
                if (!clash || attempt >= MAX_GENERATION_ATTEMPTS) {
                    throw error;
                }
            }
        }
    }

    private hash(rawKey: string): string {
        return createHash('sha256').update(rawKey, 'utf8').digest('hex');
    }

    private legacyHash(rawKey: string): string {
        return createHmac('sha256', this.legacyPepper).update(rawKey, 'utf8').digest('hex');
    }

    private cacheKey(keyHash: string): string {
        return `apikey:${keyHash}`;
    }
}

/** What the update changes, for the audit trail: a new label, and (v5.3) a new allowed-origins list. */
function keyChanges(existing: ApiKeyProps, dto: UpdateApiKeyDto): Record<string, { from: unknown; to: unknown }> {
    const changes: Record<string, { from: unknown; to: unknown }> = {};
    if (dto.label && dto.label !== existing.label) {
        changes.label = { from: existing.label, to: dto.label };
    }
    const before = originList(existing.allowedOrigins);
    if (dto.allowedOrigins !== undefined && !isDeepStrictEqual(before, dto.allowedOrigins)) {
        changes.allowedOrigins = { from: before, to: dto.allowedOrigins };
    }
    return changes;
}

function keyUpdate(dto: UpdateApiKeyDto): Prisma.ApiKeyUpdateInput {
    return {
        ...(dto.label !== undefined ? { label: dto.label } : {}),
        ...(dto.allowedOrigins !== undefined ? { allowedOrigins: dto.allowedOrigins ?? Prisma.DbNull } : {})
    };
}

/** v5.7 API §3.1: a secret key is refused from any browser origin, so it takes none. */
function assertOriginsApplicable(keyType: string, allowedOrigins: string[] | null | undefined): void {
    if (allowedOrigins && allowedOrigins.length > 0 && keyType !== ApiKeyType.PUBLISHABLE) {
        throw new BaseException(
            'origins_not_applicable',
            'Only a publishable key takes allowed origins: a secret key is refused from any browser origin',
            HttpStatus.UNPROCESSABLE_ENTITY,
            'allowed_origins'
        );
    }
}
