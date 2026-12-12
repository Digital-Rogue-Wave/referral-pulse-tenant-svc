import { HttpStatus, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { createHash } from 'crypto';
import * as jwt from 'jsonwebtoken';
import { JwksClient } from 'jwks-rsa';
import { ulid } from 'ulid';

import type { IInternalTokenClaims, IJwtPayload } from '@app/types';

import { AuthorizationService } from '@common/auth/authz/authorization.service';
import { ALL_PERMISSIONS } from '@common/auth/authz/permission-catalog';
import { BaseException } from '@common/exceptions/base.exceptions';
import { AppLoggerService } from '@common/logging/app-logger.service';
import { RedisService } from '@common/redis/redis.service';
import { PrivilegedDatabaseService } from '@app/database/privileged-database.service';
import { ApiKeyService } from '@app/features/api-key/api-key.service';
import { AuditLogWriter } from '@app/features/audit-log/audit-log.writer';
import { OpenedSession, SessionIndexService } from '@app/features/session/session-index.service';
import { ApiKeyType } from '@domains/api-key';
import { TenantStatus } from '@domains/tenant/tenant.types';

import type { AllConfigType } from '@config/config.type';

import { InternalTokenService, IssuedToken, PlatformAccessClaims } from './internal-token.service';
import { SUPER_ADMIN_TOKEN_TTL_SECONDS, superAdminAuditAction } from './super-admin-access';

/** API-key exchanges are re-resolved at least this often so a revocation lands within a minute. */
const API_KEY_EXCHANGE_TTL_SECONDS = 60;
/** The only routes an API key may reach (R-SDK-02, API §2): event ingestion and the SDK endpoints, with or without `/api`. */
const API_KEY_ROUTES = /^(\/api)?\/v1\/(events|sdk)(\/|\?|$)/;

/** What a key on any other route is told: the endpoint wants a dashboard token instead (US1.4.3 AC2). */
export const API_KEY_ROUTE_REFUSAL =
    'API keys reach only /v1/events, /v1/events/batch and /v1/sdk/*; call this endpoint with an OAuth2 dashboard access token (Authorization: Bearer <JWT>)';

export interface ResolvedCredential extends IssuedToken {
    claims: IInternalTokenClaims;
}

/** What the gateway forwards about the request being authorized (Traefik forwardAuth `X-Forwarded-*`). */
export interface ExchangeContext {
    method?: string;
    uri?: string;
}

/**
 * Turns whatever credential the caller presented into the platform's internal JWT
 * (Architecture §13.1, API Contract §2):
 *
 * - `rai_live_` / `rai_pub_` API key → `{ source: 'api_key', key_type, key_id, tenant_id }`, no `perms`
 *   (keys are gated to ingestion/SDK and are never Keto subjects).
 * - Ory Hydra user token (dashboard) → `{ source: 'dashboard', user_id, tenant_id, perms }`, where `perms`
 *   is resolved from Keto now. An identity with no membership yet (an invitee) gets a token without a
 *   tenant, usable only on tenant-optional routes.
 *
 * Closed tenants are refused here, once, instead of in every service. A member's exchange opens a session in the session
 * index (v5.2 DB Model §3 `sessions`, US1.2.4); removal, disable and tenant closure revoke it, and a revoked session's
 * token is refused. A new sign-in of a removed member carries no tenant, like an invitee's.
 * User-token exchanges are cached by credential hash until shortly before the minted internal JWT expires (at most
 * `INTERNAL_JWT_TTL_SECONDS`); a cached member exchange is used only while Redis still mirrors its session, so a
 * revocation takes effect on the next request. Redis is best effort throughout: when it fails, the exchange is resolved
 * from Postgres (users, sessions) and Keto, so valid sessions keep working.
 */
/**
 * The cached exchange keys of one member (`authn:exchange:*`), so they can be dropped together. Under the tenant, like
 * every key of tenant data (US1.3.7 AC3); the exchange cache itself is keyed by the credential's hash, which resolves
 * the tenant (global by design, like `apikey:{hash}`).
 */
function userExchangesKey(tenantId: string, userId: string): string {
    return `${tenantId}:authn:exchange:user:${userId}`;
}

/** The cached exchange keys that carry one tenant, so a deleted tenant's can be dropped together. */
function tenantExchangesKey(tenantId: string): string {
    return `${tenantId}:authn:exchanges`;
}

@Injectable()
export class CredentialResolverService {
    private readonly hydraJwks: JwksClient;
    private readonly hydra: { issuer: string; audience: string; algorithms: jwt.Algorithm[]; clockTolerance: number };
    private readonly platformConsoleClientId: string;

    constructor(
        configService: ConfigService<AllConfigType>,
        private readonly prisma: PrivilegedDatabaseService,
        private readonly redis: RedisService,
        private readonly apiKeys: ApiKeyService,
        private readonly authorization: AuthorizationService,
        private readonly internalTokens: InternalTokenService,
        private readonly auditLog: AuditLogWriter,
        private readonly sessions: SessionIndexService,
        private readonly logger: AppLoggerService
    ) {
        this.logger.setContext(CredentialResolverService.name);
        const auth = configService.getOrThrow('auth', { infer: true });
        this.platformConsoleClientId = auth.platformConsoleClientId;
        this.hydraJwks = new JwksClient({ jwksUri: auth.jwksUri, cache: true, rateLimit: true });
        this.hydra = {
            issuer: auth.issuer,
            audience: auth.audience,
            algorithms: auth.algorithms as jwt.Algorithm[],
            clockTolerance: auth.clockTolerance
        };
    }

    async resolve(credential: string, context: ExchangeContext = {}): Promise<ResolvedCredential> {
        // API keys are resolved through their own cache, which revocation and rotation clear immediately.
        if (this.isApiKey(credential)) {
            return this.resolveApiKey(credential, context.uri);
        }
        if (this.isPlatformConsoleToken(credential)) {
            return this.resolvePlatformToken(credential);
        }
        const platformAccess = this.readPlatformAccess(credential);
        if (platformAccess) {
            // Never cached: each Super Admin request is checked against the live platform grant and audited.
            return this.resolvePlatformAccess(platformAccess, context);
        }

        const tokenHash = createHash('sha256').update(credential).digest('hex');
        const cacheKey = `authn:exchange:${tokenHash}`;
        const cached = await this.cached(cacheKey);
        if (cached && new Date(cached.expiresAt).getTime() - Date.now() > 30_000 && (await this.sessionStillOpen(cached, tokenHash))) {
            return { ...cached, expiresAt: new Date(cached.expiresAt) };
        }

        const resolved = await this.resolveUserToken(credential, tokenHash);
        await this.cache(cacheKey, resolved);
        return resolved;
    }

    /** A cached member exchange counts only while its session is mirrored: revocation drops the mirror. */
    private async sessionStillOpen(cached: ResolvedCredential, tokenHash: string): Promise<boolean> {
        const tenantId = cached.claims.tenant_id;
        if (!cached.claims.user_id || !tenantId) {
            return true;
        }
        return this.sessions.isMirrored(tenantId, tokenHash);
    }

    /** Best effort: an unreadable cache is a miss, resolved from Postgres and Keto (US1.2.4 AC3). */
    private async cached(cacheKey: string): Promise<ResolvedCredential | undefined> {
        try {
            return await this.redis.get<ResolvedCredential>(cacheKey, { tenantScoped: false });
        } catch (error) {
            this.warnRedis('read', error);
            return undefined;
        }
    }

    private async cache(cacheKey: string, resolved: ResolvedCredential): Promise<void> {
        const ttl = Math.floor((resolved.expiresAt.getTime() - Date.now()) / 1000) - 30;
        if (ttl <= 0) {
            return;
        }
        try {
            await this.redis.set(cacheKey, resolved, { tenantScoped: false, ttl });
            if (resolved.claims.user_id) {
                await this.redis.addToSet(userExchangesKey(resolved.claims.tenant_id ?? '', resolved.claims.user_id), cacheKey, ttl);
            }
            if (resolved.claims.tenant_id) {
                await this.redis.addToSet(tenantExchangesKey(resolved.claims.tenant_id), cacheKey, ttl);
            }
        } catch (error) {
            this.warnRedis('write', error);
        }
    }

    private warnRedis(operation: 'read' | 'write', error: unknown): void {
        this.logger.warn(`Exchange cache ${operation} failed; resolving without it`, { reason: error instanceof Error ? error.message : 'unknown' });
    }

    /**
     * Drops every cached exchange of `userId`, so their next request is resolved again from the database and Keto.
     * Called when a member is removed or their role changes (US1.2.4 F1).
     */
    async forgetUser(tenantId: string, userId: string): Promise<number> {
        return this.dropExchanges(userExchangesKey(tenantId, userId));
    }

    /** Drops every cached exchange that carries `tenantId`: a deleted tenant authenticates nobody, cached or not. */
    async forgetTenant(tenantId: string): Promise<number> {
        return this.dropExchanges(tenantExchangesKey(tenantId));
    }

    private async dropExchanges(indexKey: string): Promise<number> {
        const keys = await this.redis.takeSet(indexKey);
        await Promise.all(keys.map((key) => this.redis.del(key, false)));
        return keys.length;
    }

    /** Routing only: the token is fully verified, with the platform audience, before anything is trusted. */
    private isPlatformConsoleToken(credential: string): boolean {
        const claims = jwt.decode(credential) as { client_id?: string } | null;
        return Boolean(claims?.client_id) && claims?.client_id === this.platformConsoleClientId;
    }

    /**
     * ReferralAI staff (Product Spec R-ACT-02). A platform-console token never resolves to a tenant membership: it
     * becomes a platform token with no tenant, usable only on `@PlatformAdmin` routes.
     */
    private async resolvePlatformToken(token: string): Promise<ResolvedCredential> {
        const payload = await this.verifyHydraToken(token, this.platformConsoleClientId);
        if (payload.client_id !== this.platformConsoleClientId) {
            throw this.unauthenticated('expired_token', 'Invalid or expired token');
        }
        const claims: IInternalTokenClaims = { ...staffClaims(payload.sub), email: payload.email ?? null };
        return { ...this.internalTokens.issue(`staff:${payload.sub}`, claims, new Date(payload.exp * 1000)), claims };
    }

    /**
     * A platform access token (v5.5 US1.2.13) becomes a Super Admin token for its tenant, valid one minute at most. Each
     * call checks the live platform grant and the tenant again, and is written to the tenant's audit trail as
     * `super_admin.read|write`. The services behind the gateway know this principal as `source: super_admin`, so the
     * token they receive keeps that name until each of them reads `platform`.
     */
    private async resolvePlatformAccess(access: PlatformAccessClaims & { exp: number }, context: ExchangeContext): Promise<ResolvedCredential> {
        const { identity_id: identityId, tenant_id: tenantId } = access;
        if (!(await this.authorization.isPlatformAdmin(identityId))) {
            throw new BaseException('authorization_error', 'Platform administrator access required', HttpStatus.FORBIDDEN);
        }
        await this.assertTenantOpen(tenantId);
        await this.recordSuperAdminAccess(identityId, tenantId, context);

        const claims: IInternalTokenClaims = { ...staffClaims(identityId), tenant_id: tenantId, source: 'super_admin', perms: [...ALL_PERMISSIONS] };
        const notAfter = new Date(Math.min(access.exp * 1000, Date.now() + SUPER_ADMIN_TOKEN_TTL_SECONDS * 1000));
        return { ...this.internalTokens.issue(`staff:${identityId}`, claims, notAfter), claims };
    }

    private readPlatformAccess(credential: string): (PlatformAccessClaims & { exp: number }) | null {
        try {
            return this.internalTokens.readPlatformAccess(credential);
        } catch {
            throw this.unauthenticated('expired_token', 'Invalid or expired token');
        }
    }

    /** v5.3 DB Model `audit_log`: every Super Admin access to tenant data, `actor = super_admin:{id}`. */
    private async recordSuperAdminAccess(identityId: string, tenantId: string, context: ExchangeContext): Promise<void> {
        await this.auditLog.record(this.prisma, [
            {
                id: ulid(),
                tenantId,
                actor: `super_admin:${identityId}`,
                action: superAdminAuditAction(context.method),
                targetType: 'tenant',
                targetId: tenantId,
                after: { method: context.method ?? null, uri: context.uri ?? null },
                occurredAt: new Date()
            }
        ]);
    }

    private isApiKey(credential: string): boolean {
        return credential.startsWith('rai_live_') || credential.startsWith('rai_pub_');
    }

    /**
     * `forwardedUri` is the route the gateway is guarding (Traefik's X-Forwarded-Uri); a service exchanging a key for
     * itself (Event Ingestion) sends none. A key headed anywhere but ingestion is refused here, where the key is known,
     * and logged by its last four characters only (US1.4.3); each service's guard refuses it too.
     */
    private async resolveApiKey(rawKey: string, forwardedUri?: string): Promise<ResolvedCredential> {
        const apiKey = await this.apiKeys.validateKey(rawKey);
        if (!apiKey) {
            throw this.unauthenticated('invalid_api_key', 'Invalid API key');
        }
        if (forwardedUri !== undefined && !API_KEY_ROUTES.test(forwardedUri)) {
            this.logger.warn('API key refused outside ingestion', {
                tenantId: apiKey.tenantId,
                keyPrefix: rawKey.slice(-4),
                keyType: apiKey.keyType,
                path: forwardedUri.split('?')[0]
            });
            throw new BaseException('authorization_error', API_KEY_ROUTE_REFUSAL, HttpStatus.FORBIDDEN);
        }
        await this.assertTenantOpen(apiKey.tenantId);

        const claims: IInternalTokenClaims = {
            tenant_id: apiKey.tenantId,
            user_id: null,
            identity_id: null,
            email: null,
            source: 'api_key',
            key_type: apiKey.keyType === ApiKeyType.PUBLISHABLE ? 'publishable' : 'secret',
            key_id: apiKey.id,
            perms: [],
            allowed_origins: apiKey.keyType === ApiKeyType.PUBLISHABLE ? apiKey.allowedOrigins : null
        };
        const notAfter = new Date(Date.now() + API_KEY_EXCHANGE_TTL_SECONDS * 1000);
        return { ...this.internalTokens.issue(`api_key:${apiKey.id}`, claims, notAfter), claims };
    }

    private async resolveUserToken(token: string, tokenHash: string): Promise<ResolvedCredential> {
        const payload = await this.verifyHydraToken(token);
        const identityId = payload.sub;
        const user = await this.prisma.user.findFirst({
            // A disabled member (E1 D5) resolves like an identity with no membership: no tenant, no perms.
            where: { kratosIdentityId: identityId, deletedAt: null, disabledAt: null },
            select: { id: true, tenantId: true, email: true, role: true }
        });

        const claims: IInternalTokenClaims = {
            tenant_id: user?.tenantId ?? null,
            user_id: user?.id ?? null,
            identity_id: identityId,
            email: user?.email ?? payload.email ?? null,
            source: 'dashboard',
            key_type: null,
            key_id: null,
            perms: []
        };
        if (user) {
            await this.assertTenantOpen(user.tenantId);
            await this.assertSessionOpen({
                tokenHash,
                userId: user.id,
                tenantId: user.tenantId,
                role: user.role,
                expiresAt: new Date(payload.exp * 1000)
            });
            claims.perms = await this.authorization.resolvePermissions(user.id, user.tenantId);
        } else if (await this.sessions.wasRevoked(tokenHash)) {
            // A removed or disabled member presenting the token of their revoked session; a new sign-in of theirs has no
            // session yet and carries no tenant, like an invitee's.
            throw this.unauthenticated('authentication_error', 'This session was revoked');
        }

        const subject = user ? `user:${user.id}` : `identity:${identityId}`;
        return { ...this.internalTokens.issue(subject, claims, new Date(payload.exp * 1000)), claims };
    }

    /** Opens (or finds) the token's session; a revoked one is refused: the token was issued before a removal or disable. */
    private async assertSessionOpen(session: OpenedSession): Promise<void> {
        if ((await this.sessions.open(session)) === 'revoked') {
            throw this.unauthenticated('authentication_error', 'This session was revoked');
        }
    }

    /** A deleted/closed tenant authenticates nobody. Suspension and locks are enforced per route by the tenant guards. */
    private async assertTenantOpen(tenantId: string): Promise<void> {
        const tenant = await this.prisma.tenant.findUnique({ where: { id: tenantId }, select: { status: true, deletedAt: true } });
        if (!tenant || tenant.deletedAt || tenant.status === TenantStatus.CLOSED) {
            throw this.unauthenticated('authentication_error', 'This account is closed');
        }
    }

    private async verifyHydraToken(token: string, audience: string = this.hydra.audience): Promise<IJwtPayload> {
        try {
            const kid = jwt.decode(token, { complete: true })?.header.kid;
            const signingKey = await this.hydraJwks.getSigningKey(kid);
            const decoded = jwt.verify(token, signingKey.getPublicKey(), {
                issuer: this.hydra.issuer,
                audience,
                algorithms: this.hydra.algorithms,
                clockTolerance: this.hydra.clockTolerance
            });
            if (typeof decoded === 'string') {
                throw new Error('unexpected string payload');
            }
            return decoded as IJwtPayload;
        } catch {
            throw this.unauthenticated('expired_token', 'Invalid or expired token');
        }
    }

    private unauthenticated(code: 'invalid_api_key' | 'expired_token' | 'authentication_error', message: string): BaseException {
        return new BaseException(code, message, HttpStatus.UNAUTHORIZED);
    }
}

/** A ReferralAI staff principal: an identity, never a user of a tenant, with no permission of its own. */
const staffClaims = (identityId: string): IInternalTokenClaims => ({
    tenant_id: null,
    user_id: null,
    identity_id: identityId,
    email: null,
    source: 'platform',
    key_type: null,
    key_id: null,
    perms: []
});
