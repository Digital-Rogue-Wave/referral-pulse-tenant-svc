import { HttpStatus, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma-gen/generated/client';
import { ulid } from 'ulid';

import { DatabaseService } from '@app/database/database.service';
import { PrivilegedDatabaseService } from '@app/database/privileged-database.service';
import type { IAuthenticatedUser } from '@app/types';
import { AuthorizationService } from '@common/auth/authz/authorization.service';
import type { NangoConnectLink } from '@common/clients/nango.client';
import { TenantContextService } from '@common/tenant-aware/tenant-context.service';
import { TenantAwareService } from '@common/tenant-aware/tenant-aware.service';
import { TransactionEventEmitterService } from '@common/events/transaction-event-emitter.service';
import { AppLoggerService } from '@common/logging/app-logger.service';
import { RedisService } from '@common/redis/redis.service';
import type { AllConfigType } from '@config/config.type';
import { BaseException } from '@common/exceptions/base.exceptions';
import { cursorPage, CursorPage, ListQueryDto } from '@common/http-contract/cursor-page';

import {
    ConnectionCreatedEvent,
    ConnectionCredentialReadEvent,
    ConnectionDirection,
    ConnectionEvents,
    ConnectionProps,
    ConnectionProvider,
    ConnectionResponse,
    ConnectionRevokedEvent,
    ConnectionRotatedEvent,
    ConnectionStatus,
    ConnectionSummaryResponse,
    ConnectionSyncFailedEvent,
    ConnectionSyncFailureDto,
    ConnectionTestError,
    ConnectionTestResponse,
    ConnectionVerifiedEvent,
    ConnectSessionDto,
    ConnectSessionResponse,
    CreateConnectionDto,
    DIRECTION_OF,
    InternalConnectionCredentialDto,
    InternalConnectionDto,
    InternalConnectionVerifiedDto,
    OutboundCredentials,
    PREVIOUS_SIGNING_SECRET_GRACE_MS,
    PURPOSE_OF,
    receiverUrl,
    receivesCallbacks,
    REVOKED_CONNECTION_MARKER_TTL_SECONDS,
    revokedConnectionMarkerKey,
    RotateConnectionDto,
    sourcesOf,
    toConnectionResponse,
    toConnectionSummary
} from '@domains/connection';

import { invalidCredentials } from './connection-check';
import { AcceptedCredentials, acceptCredentials } from './connection-credentials';
import { ConnectionTester } from './connection-tester';
import { isAuthorisedByLink, isHeldByNango, NangoConnections } from './nango-connections';
import { ProviderWebhooks } from './provider-webhooks';
import { ProviderSecretCipher } from './provider-secret.cipher';

const LIVE = { not: ConnectionStatus.REVOKED } as const;

/** Shorter fragments of a credential are left alone in a failure reason: they would redact ordinary words. */
const MIN_REDACTED_LENGTH = 6;

/**
 * Connections (v5.5 API §3.16): a tenant's credentialed link to a provider. The connection's id is the
 * `{connection_id}` in ingestion's `/inbound/{provider}/{connection_id}`, so the callback URL itself names the tenant
 * and the secret. Lifecycle: `pending_verification` → `active` on the first verified callback or a successful
 * outbound test → `revoked`. Credentials are never returned to a tenant: inbound secrets are sealed here,
 * outbound ones are held by Nango or, for the providers it does not know, sealed here too.
 */
@Injectable()
export class ConnectionService {
    constructor(
        private readonly prisma: DatabaseService,
        private readonly privileged: PrivilegedDatabaseService,
        private readonly tenantContext: TenantContextService,
        private readonly tenantAware: TenantAwareService,
        private readonly txEventEmitter: TransactionEventEmitterService,
        private readonly cipher: ProviderSecretCipher,
        private readonly tester: ConnectionTester,
        private readonly nango: NangoConnections,
        private readonly authorization: AuthorizationService,
        private readonly logger: AppLoggerService,
        private readonly redis: RedisService,
        private readonly configService: ConfigService<AllConfigType>,
        private readonly webhooks: ProviderWebhooks
    ) {
        this.logger.setContext(ConnectionService.name);
    }

    /** Tenant-scoped ProviderConnection delegate */
    private get connection() {
        return this.tenantAware.forModel(this.prisma.providerConnection);
    }

    async create(userId: string, dto: CreateConnectionDto): Promise<ConnectionResponse> {
        const tenantId = this.tenantAware.getRequiredTenantId();
        const credentials = acceptCredentials(dto.provider, dto.credentials, 'create');
        const direction = this.directionOf(dto, !!credentials.outboundKey);
        const config = dto.config ?? {};
        if ('nangoConnectionId' in config) {
            throw new BaseException('invalid_request', 'config.nango_connection_id is set by the platform', HttpStatus.BAD_REQUEST, 'config');
        }
        assertConfig(dto.provider, config, credentials);
        // Checked before Nango is called, so a duplicate leaves nothing there; the index still decides between two at once.
        if (await this.connection.findFirst({ where: { provider: dto.provider, status: LIVE } })) {
            throw alreadyConnected(dto.provider);
        }

        const owner = { id: ulid(), tenantId };
        const link = isAuthorisedByLink(dto.provider) ? await this.nango.connectLink(dto.provider, config, owner) : null;
        const outbound = await this.storeKey(dto.provider, credentials.outboundKey, config, owner);

        try {
            const created = await this.prisma.$transaction(async (tx) => {
                const row = (await tx.providerConnection.create({
                    data: {
                        id: owner.id,
                        tenantId,
                        provider: dto.provider,
                        purpose: PURPOSE_OF[dto.provider],
                        direction,
                        name: dto.name ?? null,
                        signingSecretEncrypted: credentials.signingSecret ? this.cipher.encrypt(credentials.signingSecret) : null,
                        credentialsEncrypted: outbound.sealed,
                        config: outbound.config as Prisma.InputJsonValue,
                        createdBy: userId
                    }
                })) as ConnectionProps;
                this.txEventEmitter.emitAfterCommit(
                    ConnectionEvents.CREATED,
                    new ConnectionCreatedEvent(row.id, tenantId, { ...facts(row), createdBy: userId }, userId)
                );
                return row;
            });
            this.logger.log('Connection created', { connectionId: created.id, provider: created.provider });
            return this.toResponse(created, link);
        } catch (error) {
            await this.forgetInNango(dto.provider, outbound.config);
            // `idx_connections_live` — one live connection per tenant per provider, so a second one cannot quietly take
            // over the callbacks of the first.
            throw isUniqueViolation(error) ? alreadyConnected(dto.provider) : error;
        }
    }

    /**
     * v5.7 API §3.16: `{ provider }` → a 30-minute Nango session. The pending Connection is created with it, so the
     * provider's approval binds to a row of this tenant (the Nango connection carries its id as a tag).
     */
    async connectSession(userId: string, dto: ConnectSessionDto): Promise<ConnectSessionResponse> {
        if (!isAuthorisedByLink(dto.provider)) {
            throw new BaseException(
                'invalid_request',
                `A ${dto.provider} connection is created with its credentials`,
                HttpStatus.BAD_REQUEST,
                'provider'
            );
        }
        const { id, sessionToken, connectLinkExpiresAt } = await this.create(userId, { provider: dto.provider });
        // `create` always opens a session for a provider authorised by link.
        return { sessionToken: sessionToken as string, expiresAt: connectLinkExpiresAt as Date, connectionId: id };
    }

    /** The full view for who manages connections, the reduced one for who may read campaigns (v5.5 US1.5.10). */
    async findAll(query: ListQueryDto, user: IAuthenticatedUser): Promise<CursorPage<ConnectionSummaryResponse>> {
        const view = await this.viewFor(user);
        return cursorPage(this.connection, {}, query, (row) => view(row as ConnectionProps));
    }

    async findOne(id: string, user: IAuthenticatedUser): Promise<ConnectionSummaryResponse> {
        const row = (await this.connection.findFirst({ where: { id } })) as ConnectionProps | null;
        if (!row) {
            throw notFound(id);
        }
        return (await this.viewFor(user))(row);
    }

    private async viewFor(user: IAuthenticatedUser): Promise<(row: ConnectionProps) => ConnectionSummaryResponse> {
        // A Super Admin holds every permission and is no Keto subject of the tenant (see PermissionGuard).
        const manages =
            user.source === 'super_admin' ||
            (!user.isServiceToken && (await this.authorization.userHas(user.userId, user.tenantId, 'api_keys:manage')));
        return manages ? (row) => this.toResponse(row) : toConnectionSummary;
    }

    /**
     * Replaces credentials. A new signing secret keeps the old one honoured for 24 hours (v5.2 API §3.16), so the
     * provider's console can be updated without dropping callbacks; an outbound credential is replaced outright.
     */
    async rotate(id: string, userId: string, dto: RotateConnectionDto): Promise<ConnectionResponse> {
        const existing = await this.findLive(id);
        const provider = existing.provider as ConnectionProvider;
        const credentials = acceptCredentials(provider, dto.credentials, 'rotate');
        assertConfig(provider, configOf(existing), credentials);
        const link = isAuthorisedByLink(provider) ? await this.nango.connectLink(provider, configOf(existing), existing) : null;
        const outbound = credentials.outboundKey
            ? await this.storeKey(provider, credentials.outboundKey, withoutNangoId(configOf(existing)), existing)
            : null;
        const rotatedAt = new Date();
        const oldSecretValidUntil = credentials.signingSecret ? new Date(rotatedAt.getTime() + PREVIOUS_SIGNING_SECRET_GRACE_MS) : null;

        const rotated = await this.prisma.$transaction(async (tx) => {
            const row = (await tx.providerConnection.update({
                where: { id },
                data: {
                    ...(credentials.signingSecret
                        ? {
                              signingSecretEncrypted: this.cipher.encrypt(credentials.signingSecret),
                              previousSigningSecretEncrypted: existing.signingSecretEncrypted ?? null,
                              previousSecretValidUntil: existing.signingSecretEncrypted ? oldSecretValidUntil : null
                          }
                        : {}),
                    ...(outbound
                        ? {
                              // A billing connection that receives its restricted key can now be called too.
                              direction: ConnectionDirection.BOTH,
                              credentialsEncrypted: outbound.sealed,
                              config: outbound.config as Prisma.InputJsonValue
                          }
                        : {})
                }
            })) as ConnectionProps;
            this.txEventEmitter.emitAfterCommit(
                ConnectionEvents.ROTATED,
                new ConnectionRotatedEvent(
                    id,
                    existing.tenantId,
                    { ...facts(row), rotatedAt, oldSecretValidUntil: row.previousSecretValidUntil ?? null, rotatedBy: userId },
                    userId
                )
            );
            return row;
        });
        if (outbound) {
            await this.forgetInNango(provider, configOf(existing));
        }
        this.logger.log('Connection rotated', { connectionId: id, signingSecret: !!credentials.signingSecret, outbound: !!outbound });
        return this.toResponse(rotated, link);
    }

    /** The outbound connectivity check (v5.5 US1.5.9); success activates a pending connection. A failure is an answer. */
    async test(id: string, userId: string): Promise<ConnectionTestResponse> {
        const existing = await this.bindIfAuthorised(await this.findLive(id));
        const error = await this.check(existing);
        if (!error) {
            await this.activate(existing, 'test', userId);
        }
        this.logger.log('Connection tested', { connectionId: id, ok: !error, code: error?.code });
        return { ok: !error, checkedAt: new Date(), error };
    }

    private async check(row: ConnectionProps): Promise<ConnectionTestError | null> {
        if (!isHeldByNango(row.provider)) {
            return this.tester.check(row.provider as ConnectionProvider, this.openSealed(row).apiKey, configOf(row));
        }
        const ref = this.nango.refOf(row.provider, configOf(row));
        if (ref) {
            return this.nango.check(row.provider, ref);
        }
        return invalidCredentials(
            isAuthorisedByLink(row.provider)
                ? 'The account is not authorised yet: open the connect link'
                : 'No restricted key is stored; the connection turns active on its first verified callback'
        );
    }

    /** The tenant used the connect link: self-hosted Nango sends no webhook, so we look the connection up by its tag. */
    private async bindIfAuthorised(row: ConnectionProps): Promise<ConnectionProps> {
        if (!isAuthorisedByLink(row.provider) || this.nango.refOf(row.provider, configOf(row))) {
            return row;
        }
        const nangoConnectionId = await this.nango.findAuthorised(row.provider, configOf(row), row.id);
        return nangoConnectionId ? this.bind(row, nangoConnectionId) : row;
    }

    private async bind(row: ConnectionProps, nangoConnectionId: string): Promise<ConnectionProps> {
        const config = { ...configOf(row), nangoConnectionId };
        await this.prisma.$transaction((tx) =>
            tx.providerConnection.updateMany({ where: { id: row.id, status: LIVE }, data: { config: config as Prisma.InputJsonValue } })
        );
        return { ...row, config };
    }

    /** Revokes a connection: its callbacks stop being accepted, its outbound use stops, its slot is freed. */
    async revoke(id: string, userId: string): Promise<void> {
        const existing = await this.findLive(id);
        await this.prisma.$transaction(async (tx) => {
            const row = (await tx.providerConnection.update({
                where: { id },
                data: { status: ConnectionStatus.REVOKED, revokedAt: new Date() }
            })) as ConnectionProps;
            this.txEventEmitter.emitAfterCommit(
                ConnectionEvents.REVOKED,
                new ConnectionRevokedEvent(id, existing.tenantId, { ...facts(row), revokedBy: userId }, userId)
            );
        });
        await this.markRevoked(id);
        const ref = this.nango.refOf(existing.provider, configOf(existing));
        if (ref) {
            await this.webhooks.removeAll(existing.provider, ref, sourcesOf(existing));
        }
        await this.forgetInNango(existing.provider, configOf(existing));
        this.logger.log('Connection revoked', { connectionId: id, provider: existing.provider });
    }

    /**
     * What Event Ingestion caches to verify a callback: the inbound signing secret, and the previous one while its
     * 24 hours last — never an outbound credential. Cross-tenant by design: the path's connection id resolves the
     * tenant. Null (the receiver's 404) for an unknown or revoked connection, or one that receives no callbacks.
     */
    async findForReceiver(provider: ConnectionProvider, connectionId: string): Promise<InternalConnectionDto | null> {
        // Privileged read: the connection id is what tells us the tenant (v5.2 DB Model §0.8).
        const row = (await this.privileged.providerConnection.findFirst({
            where: { id: connectionId, provider, status: LIVE }
        })) as ConnectionProps | null;
        if (!row || !receivesCallbacks(row.direction)) {
            return null;
        }
        const previousValid = !!row.previousSigningSecretEncrypted && !!row.previousSecretValidUntil && row.previousSecretValidUntil > new Date();
        return {
            connectionId: row.id,
            tenantId: row.tenantId,
            provider: row.provider,
            direction: row.direction,
            status: row.status,
            signingSecret: row.signingSecretEncrypted ? this.cipher.decrypt(row.signingSecretEncrypted) : null,
            previousSigningSecret: previousValid ? this.cipher.decrypt(row.previousSigningSecretEncrypted!) : null,
            previousSecretValidUntil: previousValid ? row.previousSecretValidUntil! : null,
            sourceSigningSecrets: Object.values(sourcesOf(row)).flatMap(({ signingSecretEncrypted }) =>
                signingSecretEncrypted ? [this.cipher.decrypt(signingSecretEncrypted)] : []
            ),
            config: configOf(row)
        };
    }

    /**
     * Event Ingestion's report of a connection's first verified callback (v5.2 US1.5.2 AC1). Idempotent. For a CRM the
     * callback is Nango's "authorised", and names the connection it created.
     */
    async markVerifiedByCallback(connectionId: string, clientId: string, nangoConnectionId?: string): Promise<InternalConnectionVerifiedDto | null> {
        const row = await this.liveById(connectionId);
        if (!row) {
            return null;
        }
        if (nangoConnectionId && !(await this.nango.belongsTo(row.provider, configOf(row), nangoConnectionId, row.id))) {
            throw new BaseException('invalid_request', 'This Nango connection was not created for this connection', HttpStatus.BAD_REQUEST);
        }
        const status = await this.inTenantOf(row, async () => {
            if (nangoConnectionId && configOf(row).nangoConnectionId !== nangoConnectionId) {
                await this.bind(row, nangoConnectionId);
            }
            return this.activate(row, 'callback', `service:${clientId}`);
        });
        return { connectionId, status };
    }

    /**
     * `GET /internal/connections/{id}/credential` (v5.2 API §3.16): the outbound credential for one provider call by
     * reward- or notification-service. The audit row is written in the same transaction, so no credential leaves
     * without one (US1.5.4 AC2).
     */
    async credentialFor(connectionId: string, clientId: string): Promise<InternalConnectionCredentialDto | null> {
        const found = await this.liveById(connectionId);
        if (!found) {
            return null;
        }
        const credentials = await this.outboundOf(found);
        return this.inTenantOf(found, () =>
            this.prisma.$transaction(async (tx) => {
                const row = (await tx.providerConnection.findFirst({ where: { id: connectionId, status: LIVE } })) as ConnectionProps | null;
                if (!row) {
                    return null;
                }
                this.txEventEmitter.emitAfterCommit(
                    ConnectionEvents.CREDENTIAL_READ,
                    new ConnectionCredentialReadEvent(row.id, row.tenantId, `service:${clientId}`)
                );
                return { ...facts(row), tenantId: row.tenantId, credentials, config: configOf(row) };
            })
        );
    }

    /**
     * `POST /internal/connections/{id}/sync-failed` (US1.5.2 AC3): a service whose outbound job on the connection failed
     * reports it, and `connection.sync_failed` tells the platform. The status stays as it is — one failed job does not
     * revoke a connection. Any of the connection's own credentials quoted in the reason (a provider echoing the token it
     * refused) is removed first: credentials never travel on the bus.
     */
    async recordSyncFailure(
        connectionId: string,
        clientId: string,
        failure: ConnectionSyncFailureDto
    ): Promise<InternalConnectionVerifiedDto | null> {
        const row = await this.liveById(connectionId);
        if (!row) {
            return null;
        }
        const reason = await this.withoutCredentials(row, failure.reason);
        await this.inTenantOf(row, () =>
            this.prisma.$transaction(async () => {
                this.txEventEmitter.emitAfterCommit(
                    ConnectionEvents.SYNC_FAILED,
                    new ConnectionSyncFailedEvent(row.id, row.tenantId, { ...facts(row), jobId: failure.jobId, reason }, `service:${clientId}`)
                );
            })
        );
        return { connectionId, status: row.status };
    }

    private async withoutCredentials(row: ConnectionProps, reason: string): Promise<string> {
        const signing = row.signingSecretEncrypted ? this.cipher.decrypt(row.signingSecretEncrypted) : null;
        const { apiKey } = await this.outboundOf(row);
        // A Chargebee secret is `user:password`: either half may be quoted on its own.
        const secrets = [signing, ...(signing?.split(':') ?? []), apiKey].filter(
            (secret): secret is string => typeof secret === 'string' && secret.length >= MIN_REDACTED_LENGTH
        );
        return secrets.reduce((text, secret) => text.split(secret).join('[redacted]'), reason);
    }

    /** A service caller names a connection by id only: the privileged read finds it, and with it the tenant (§0.8). */
    private async liveById(connectionId: string): Promise<ConnectionProps | null> {
        return (await this.privileged.providerConnection.findFirst({ where: { id: connectionId, status: LIVE } })) as ConnectionProps | null;
    }

    /** The write that follows runs as that tenant, so row-level security still binds it. */
    private inTenantOf<T>(row: ConnectionProps, work: () => Promise<T>): Promise<T> {
        return this.tenantContext.runWithContext({ tenantId: row.tenantId }, work);
    }

    /** Pending → active, once: the conditional update makes concurrent callbacks emit `connection.verified` a single time. */
    private async activate(row: ConnectionProps, source: 'callback' | 'test', actor: string): Promise<string> {
        const verifiedAt = new Date();
        return this.prisma.$transaction(async (tx) => {
            const { count } = await tx.providerConnection.updateMany({
                where: { id: row.id, status: ConnectionStatus.PENDING_VERIFICATION },
                data: { status: ConnectionStatus.ACTIVE, lastVerifiedAt: verifiedAt }
            });
            if (count === 0) {
                await tx.providerConnection.updateMany({
                    where: { id: row.id, status: ConnectionStatus.ACTIVE },
                    data: { lastVerifiedAt: verifiedAt }
                });
                return row.status;
            }
            this.txEventEmitter.emitAfterCommit(
                ConnectionEvents.VERIFIED,
                new ConnectionVerifiedEvent(
                    row.id,
                    row.tenantId,
                    { ...facts({ ...row, status: ConnectionStatus.ACTIVE }), verifiedAt, source },
                    actor
                )
            );
            return ConnectionStatus.ACTIVE;
        });
    }

    /**
     * The provider matrix fixes the direction (v5.5 API §3.16), and a restricted key opens the outbound side of a billing
     * connection; a client that sends another one is told so.
     */
    private directionOf(dto: CreateConnectionDto, hasOutboundKey: boolean): string {
        const fixed = hasOutboundKey ? ConnectionDirection.BOTH : DIRECTION_OF[dto.provider];
        if (dto.direction && dto.direction !== fixed) {
            throw new BaseException(
                'invalid_request',
                `A ${dto.provider} connection is ${fixed}, not ${dto.direction}`,
                HttpStatus.BAD_REQUEST,
                'direction'
            );
        }
        return fixed;
    }

    /** Where an outbound key goes: to Nango when it holds this provider's credentials, else sealed in our own row. */
    private async storeKey(
        provider: ConnectionProvider,
        key: string | undefined,
        config: Record<string, unknown>,
        owner: { id: string; tenantId: string }
    ): Promise<{ sealed: string | null; config: Record<string, unknown> }> {
        if (!key) {
            return { sealed: null, config };
        }
        if (!isHeldByNango(provider)) {
            return { sealed: this.cipher.encrypt(JSON.stringify({ apiKey: key } satisfies OutboundCredentials)), config };
        }
        return { sealed: null, config: { ...config, nangoConnectionId: await this.nango.importKey(provider, key, config, owner) } };
    }

    private async forgetInNango(provider: string, config: Record<string, unknown>): Promise<void> {
        const ref = this.nango.refOf(provider, config);
        if (ref) {
            await this.nango.remove(ref);
        }
    }

    private async outboundOf(row: ConnectionProps): Promise<OutboundCredentials> {
        const ref = this.nango.refOf(row.provider, configOf(row));
        return ref ? this.nango.credentials(ref) : this.openSealed(row);
    }

    private openSealed(row: ConnectionProps): OutboundCredentials {
        return row.credentialsEncrypted ? (JSON.parse(this.cipher.decrypt(row.credentialsEncrypted)) as OutboundCredentials) : {};
    }

    private toResponse(row: ConnectionProps, link: NangoConnectLink | null = null): ConnectionResponse {
        const response = toConnectionResponse(row);
        return {
            ...response,
            ...(response.inboundUrl ? { inboundUrl: this.inboundUrlOf(row.provider, row.id) } : {}),
            ...(link ? { connectLink: link.url, connectLinkExpiresAt: link.expiresAt, sessionToken: link.token } : {})
        };
    }

    private inboundUrlOf(provider: string, id: string): string {
        return receiverUrl(this.configService.get('connectionConfig.inboundPublicBaseUrl', { infer: true }), provider, id);
    }

    /**
     * US1.5.3 F2: tells Event Ingestion at once, through the shared Redis, so a connection it still caches is
     * refused now rather than when `connection.revoked` reaches it or its cache expires. Best effort: the revoke is
     * committed, and the event still drops the cache entry if this write fails.
     */
    private async markRevoked(id: string): Promise<void> {
        try {
            await this.redis.getClient().set(revokedConnectionMarkerKey(id), '1', 'EX', REVOKED_CONNECTION_MARKER_TTL_SECONDS);
        } catch (error) {
            this.logger.warn('Could not mark the connection revoked for Event Ingestion; its cache drops it on connection.revoked', {
                connectionId: id,
                error: error instanceof Error ? error.message : String(error)
            });
        }
    }

    async findLive(id: string): Promise<ConnectionProps> {
        const row = (await this.connection.findFirst({ where: { id, status: LIVE } })) as ConnectionProps | null;
        if (!row) {
            throw notFound(id);
        }
        return row;
    }
}

const facts = (row: ConnectionProps) => ({ connectionId: row.id, provider: row.provider, direction: row.direction, status: row.status });

const withoutNangoId = ({ nangoConnectionId: _replaced, ...config }: Record<string, unknown>): Record<string, unknown> => config;

const configOf = (row: ConnectionProps): Record<string, unknown> => (row.config ?? {}) as Record<string, unknown>;

/** What `config` must and must not hold before the provider is called. */
function assertConfig(provider: ConnectionProvider, config: Record<string, unknown>, credentials: AcceptedCredentials): void {
    const invalid = (param: string, message: string): BaseException => new BaseException('invalid_request', message, HttpStatus.BAD_REQUEST, param);
    // The host the key is sent to is built from it.
    if (provider === ConnectionProvider.CHARGEBEE && credentials.outboundKey && !/^[a-z0-9-]{1,63}$/i.test(String(config.site ?? ''))) {
        throw invalid('config.site', 'config.site is the name of your Chargebee site (the first part of its address)');
    }
}

const alreadyConnected = (provider: string): BaseException =>
    new BaseException('connection_exists', `A ${provider} connection already exists; revoke it before creating another`, HttpStatus.CONFLICT);

const notFound = (id: string): BaseException => new BaseException('not_found', `Connection not found: ${id}`, HttpStatus.NOT_FOUND);

function isUniqueViolation(error: unknown): boolean {
    return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';
}
