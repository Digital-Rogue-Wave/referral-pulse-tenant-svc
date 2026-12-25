import { HttpStatus, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma-gen/generated/client';

import { DatabaseService } from '@app/database/database.service';
import { PrivilegedDatabaseService } from '@app/database/privileged-database.service';
import type { NangoConnectionRef } from '@common/clients/nango.client';
import { TransactionEventEmitterService } from '@common/events/transaction-event-emitter.service';
import { BaseException } from '@common/exceptions/base.exceptions';
import { AppLoggerService } from '@common/logging/app-logger.service';
import { RedisService } from '@common/redis/redis.service';
import { TenantContextService } from '@common/tenant-aware/tenant-context.service';
import type { AllConfigType } from '@config/config.type';
import {
    ConnectionEvents,
    ConnectionProps,
    ConnectionProvider,
    ConnectionPurpose,
    ConnectionRotatedEvent,
    ConnectionSource,
    ConnectionStatus,
    InternalConnectionSourceDto,
    isSourceId,
    PURPOSE_OF,
    receiverUrl,
    sourcesOf
} from '@domains/connection';

import { isAuthorisedByLink, NangoConnections } from './nango-connections';
import { CreatedWebhook, isWebhookCreatedByPlatform, notAuthorised, ProviderWebhooks } from './provider-webhooks';
import { ProviderSecretCipher } from './provider-secret.cipher';

const LIVE = { not: ConnectionStatus.REVOKED } as const;
const PURPOSES_WITH_SOURCES: ReadonlySet<ConnectionPurpose> = new Set([ConnectionPurpose.SURVEY, ConnectionPurpose.EMAIL_PLATFORM]);
/** Longer than the provider calls of one webhook (10 s each). */
const SETUP_LOCK_SECONDS = 60;

const UNKNOWN_SOURCE: ConnectionSource = { webhookId: null, signingSecretEncrypted: null, firstReceivedAt: null };

/**
 * The form or list a campaign names on a survey or email-platform Connection (v5.7 API §3.16): this service creates the
 * provider's webhook on it, and tells campaign-service what its go-live checks need (API §3.2).
 */
@Injectable()
export class ConnectionSourceService {
    constructor(
        private readonly prisma: DatabaseService,
        private readonly privileged: PrivilegedDatabaseService,
        private readonly tenantContext: TenantContextService,
        private readonly txEventEmitter: TransactionEventEmitterService,
        private readonly cipher: ProviderSecretCipher,
        private readonly nango: NangoConnections,
        private readonly webhooks: ProviderWebhooks,
        private readonly redis: RedisService,
        private readonly configService: ConfigService<AllConfigType>,
        private readonly logger: AppLoggerService
    ) {
        this.logger.setContext(ConnectionSourceService.name);
    }

    /** Idempotent. Null for a connection the campaign's tenant does not have, or one without forms or lists. */
    async prepare(connectionId: string, sourceId: string, tenantId: string, clientId: string): Promise<InternalConnectionSourceDto | null> {
        const row = await this.liveById(connectionId);
        if (!row || row.tenantId !== tenantId || !PURPOSES_WITH_SOURCES.has(PURPOSE_OF[row.provider as ConnectionProvider])) {
            return null;
        }
        const ref = this.nango.refOf(row.provider, (row.config ?? {}) as Record<string, unknown>);
        if (!ref && isAuthorisedByLink(row.provider)) {
            throw notAuthorised();
        }
        const facts = isSourceId(sourceId) ? await this.webhooks.read(row.provider, ref, sourceId) : null;
        if (!facts) {
            return { connectionId, sourceId, available: false, surveyLink: null, doubleOptIn: null, firstReceivedAt: null };
        }
        if (ref && isWebhookCreatedByPlatform(row.provider) && !sourcesOf(row)[sourceId]?.webhookId) {
            await this.createWebhook(row, ref, sourceId, clientId);
        }
        return { connectionId, sourceId, available: true, ...facts, firstReceivedAt: sourcesOf(row)[sourceId]?.firstReceivedAt ?? null };
    }

    /** Event Ingestion's report that a signed response of the form arrived; only the first one is kept. */
    async markReceived(connectionId: string, sourceId: string): Promise<void> {
        const row = await this.liveById(connectionId);
        if (row && isSourceId(sourceId) && !sourcesOf(row)[sourceId]?.firstReceivedAt) {
            await this.save(row, sourceId, (source) => ({ ...source, firstReceivedAt: source.firstReceivedAt ?? new Date().toISOString() }));
        }
    }

    /** One at a time per connection: two webhooks created together would leave the secret of the wrong one here. */
    private async createWebhook(row: ConnectionProps, ref: NangoConnectionRef, sourceId: string, clientId: string): Promise<void> {
        const lock = `connection-source:${row.id}`;
        if (!(await this.redis.setNx(lock, clientId, SETUP_LOCK_SECONDS))) {
            throw new BaseException('connection_source_busy', 'The webhook of this connection is being created; try again', HttpStatus.CONFLICT);
        }
        try {
            const current = await this.liveById(row.id);
            if (!current || sourcesOf(current)[sourceId]?.webhookId) {
                return;
            }
            const base = this.configService.get('connectionConfig.inboundPublicBaseUrl', { infer: true });
            const target = { connectionId: row.id, ref, inboundUrl: receiverUrl(base, row.provider, row.id) };
            const created = await this.webhooks.create(row.provider, target, sourceId, sourcesOf(current));
            await this.keep(current, sourceId, created, `service:${clientId}`);
            this.logger.log('Provider webhook created', { connectionId: row.id, provider: row.provider, sourceId });
        } finally {
            await this.redis.del(lock, false);
        }
    }

    private async keep(row: ConnectionProps, sourceId: string, { webhookId, signingSecret }: CreatedWebhook, actor: string): Promise<void> {
        const signingSecretEncrypted = signingSecret ? this.cipher.encrypt(signingSecret) : null;
        await this.save(
            row,
            sourceId,
            (source) => ({ ...source, webhookId, signingSecretEncrypted }),
            // Event Ingestion drops its cached secrets on it, so the first callback already verifies.
            () =>
                this.txEventEmitter.emitAfterCommit(
                    ConnectionEvents.ROTATED,
                    new ConnectionRotatedEvent(
                        row.id,
                        row.tenantId,
                        {
                            connectionId: row.id,
                            provider: row.provider,
                            direction: row.direction,
                            status: row.status,
                            rotatedAt: new Date(),
                            oldSecretValidUntil: null,
                            rotatedBy: actor
                        },
                        actor
                    )
                )
        );
    }

    /** The row lock keeps a webhook and a first response written at the same time from erasing each other. */
    private async save(
        row: ConnectionProps,
        sourceId: string,
        change: (source: ConnectionSource) => ConnectionSource,
        announce?: () => void
    ): Promise<void> {
        await this.tenantContext.runWithContext({ tenantId: row.tenantId }, () =>
            this.prisma.$transaction(async (tx) => {
                await tx.$queryRaw`SELECT id FROM connections WHERE id = ${row.id} FOR UPDATE`;
                const locked = await tx.providerConnection.findFirst({ where: { id: row.id, status: LIVE }, select: { sources: true } });
                if (!locked) {
                    return;
                }
                const sources = sourcesOf(locked);
                const changed = { ...sources, [sourceId]: change(sources[sourceId] ?? UNKNOWN_SOURCE) };
                await tx.providerConnection.updateMany({ where: { id: row.id }, data: { sources: changed as unknown as Prisma.InputJsonValue } });
                announce?.();
            })
        );
    }

    /** A service names a connection by id only: the privileged read finds it, and with it the tenant (DB Model §0.8). */
    private async liveById(connectionId: string): Promise<ConnectionProps | null> {
        return (await this.privileged.providerConnection.findFirst({ where: { id: connectionId, status: LIVE } })) as ConnectionProps | null;
    }
}
