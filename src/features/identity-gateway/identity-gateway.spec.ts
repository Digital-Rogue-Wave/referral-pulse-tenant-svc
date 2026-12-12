import { HttpStatus } from '@nestjs/common';
import type { ExecutionContext } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { mock, MockProxy } from 'jest-mock-extended';

import { createPublicKey, generateKeyPairSync } from 'crypto';
import * as jwt from 'jsonwebtoken';

import type { IAuthenticatedUser, IInternalTokenClaims } from '@app/types';

import { AuthorizationService } from '@common/auth/authz/authorization.service';
import { ALL_PERMISSIONS } from '@common/auth/authz/permission-catalog';
import { ServiceCapability } from '@common/auth/authz/keto-tuples';
import { BaseException } from '@common/exceptions/base.exceptions';
import { RedisService } from '@common/redis/redis.service';
import { DatabaseService } from '@app/database/database.service';
import { ApiKeyService } from '@app/features/api-key/api-key.service';
import { ApiKeyType } from '@domains/api-key';
import { TenantStatus } from '@domains/tenant/tenant.types';

import { AuditLogWriter } from '@app/features/audit-log/audit-log.writer';
import { SessionIndexService } from '@app/features/session/session-index.service';
import { AppLoggerService } from '@common/logging/app-logger.service';

import { CredentialResolverService } from './credential-resolver.service';
import { IdentityGatewayController } from './identity-gateway.controller';
import { InternalTokenService } from './internal-token.service';
import { TokenExchangeCallerGuard, type TokenExchangeCaller } from './token-exchange-caller.guard';

const ecKey = generateKeyPairSync('ec', {
    namedCurve: 'P-256',
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' }
});
const GATEWAY_SECRET = 'g'.repeat(40);

const loggerStub = () => ({ setContext: jest.fn(), warn: jest.fn(), log: jest.fn(), error: jest.fn(), debug: jest.fn() });

const configWith = (overrides: Record<string, unknown> = {}): ConfigService =>
    ({
        getOrThrow: (key: string) =>
            ({
                tokenIssuer: { privateKeyPem: ecKey.privateKey, ttlSeconds: 300, gatewaySecret: GATEWAY_SECRET },
                'tokenIssuer.gatewaySecret': GATEWAY_SECRET,
                auth: {
                    internalIssuer: 'referralai-tenant-svc',
                    internalAudience: 'referralai-internal',
                    jwksUri: 'http://hydra.test/.well-known/jwks.json',
                    issuer: 'http://hydra.test/',
                    audience: 'dashboard',
                    algorithms: ['RS256', 'ES256'],
                    clockTolerance: 0,
                    platformConsoleClientId: 'platform-console'
                },
                ...overrides
            })[key]
    }) as unknown as ConfigService;

const verify = (token: string): jwt.JwtPayload & IInternalTokenClaims =>
    jwt.verify(token, createPublicKey(ecKey.publicKey), {
        issuer: 'referralai-tenant-svc',
        audience: 'referralai-internal',
        algorithms: ['ES256']
    }) as jwt.JwtPayload & IInternalTokenClaims;

const claims = (overrides: Partial<IInternalTokenClaims> = {}): IInternalTokenClaims => ({
    tenant_id: 't1',
    user_id: 'u1',
    identity_id: 'kratos-1',
    email: null,
    source: 'dashboard',
    key_type: null,
    key_id: null,
    perms: ['tenant:read'],
    ...overrides
});

describe('InternalTokenService', () => {
    const tokens = new InternalTokenService(configWith());

    it('signs ES256 tokens that verify against the published JWKS key', () => {
        const { token } = tokens.issue('user:u1', claims());
        const [jwk] = tokens.jwks().keys;
        const payload = jwt.verify(token, createPublicKey({ key: jwk as unknown as import('crypto').JsonWebKey, format: 'jwk' }), {
            algorithms: ['ES256']
        }) as jwt.JwtPayload;

        expect(payload.sub).toBe('user:u1');
        expect(payload.perms).toEqual(['tenant:read']);
        expect(jwt.decode(token, { complete: true })!.header.kid).toBe(jwk!.kid);
    });

    it('uses a stable RFC 7638 thumbprint as the key id', () => {
        expect(new InternalTokenService(configWith()).jwks().keys[0]!.kid).toBe(tokens.jwks().keys[0]!.kid);
    });

    it('never outlives the credential it was exchanged for, nor the configured TTL', () => {
        const soon = new Date(Date.now() + 20_000);
        const { token, expiresAt } = tokens.issue('user:u1', claims(), soon);
        const payload = verify(token);
        expect(payload.exp! - payload.iat!).toBeLessThanOrEqual(20);
        expect(expiresAt.getTime()).toBeLessThanOrEqual(soon.getTime());

        const later = verify(tokens.issue('user:u1', claims(), new Date(Date.now() + 86_400_000)).token);
        expect(later.exp! - later.iat!).toBe(300);
    });

    it('refuses a non-P-256 signing key at start-up', () => {
        const rsa = generateKeyPairSync('rsa', {
            modulusLength: 2048,
            privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
            publicKeyEncoding: { type: 'spki', format: 'pem' }
        });
        expect(
            () =>
                new InternalTokenService(
                    configWith({ tokenIssuer: { privateKeyPem: rsa.privateKey, ttlSeconds: 300, gatewaySecret: GATEWAY_SECRET } })
                )
        ).toThrow(/P-256/);
    });
});

describe('CredentialResolverService', () => {
    let prisma: MockProxy<DatabaseService>;
    let redis: MockProxy<RedisService>;
    let apiKeys: MockProxy<ApiKeyService>;
    let authorization: MockProxy<AuthorizationService>;
    let resolver: CredentialResolverService;
    let findUser: jest.Mock;
    let findTenant: jest.Mock;
    let auditLog: MockProxy<AuditLogWriter>;
    let sessions: MockProxy<SessionIndexService>;
    let logger: MockProxy<AppLoggerService>;

    beforeEach(() => {
        prisma = mock<DatabaseService>();
        redis = mock<RedisService>();
        apiKeys = mock<ApiKeyService>();
        authorization = mock<AuthorizationService>();
        findUser = jest.fn();
        findTenant = jest.fn().mockResolvedValue({ status: TenantStatus.ACTIVE, deletedAt: null });
        (prisma as unknown as { user: unknown }).user = { findFirst: findUser };
        (prisma as unknown as { tenant: unknown }).tenant = { findUnique: findTenant };
        redis.get.mockResolvedValue(undefined);
        auditLog = mock<AuditLogWriter>();
        authorization.isPlatformAdmin.mockResolvedValue(true);
        sessions = mock<SessionIndexService>();
        sessions.open.mockResolvedValue('live');
        sessions.isMirrored.mockResolvedValue(true);
        resolver = new CredentialResolverService(
            configWith(),
            prisma,
            redis,
            apiKeys,
            authorization,
            new InternalTokenService(configWith()),
            auditLog,
            sessions,
            (logger = mock<AppLoggerService>())
        );
    });

    const stubHydra = (payload: Record<string, unknown>): void => {
        jest.spyOn(resolver as unknown as { verifyHydraToken: () => Promise<unknown> }, 'verifyHydraToken').mockResolvedValue({
            exp: Math.floor(Date.now() / 1000) + 900,
            ...payload
        });
    };

    describe('given an API key', () => {
        it('then it mints an api_key token with the key type and no permissions', async () => {
            apiKeys.validateKey.mockResolvedValue({ id: 'key-1', tenantId: 't1', keyType: ApiKeyType.PUBLISHABLE } as never);

            const resolved = await resolver.resolve('rai_pub_abc');
            const payload = verify(resolved.token);

            expect(payload).toMatchObject({ source: 'api_key', tenant_id: 't1', key_type: 'publishable', key_id: 'key-1', perms: [], user_id: null });
            expect(payload.exp! - payload.iat!).toBeLessThanOrEqual(60);
        });

        it('then a publishable key carries its allowed origins for the gateway check (v5.3)', async () => {
            apiKeys.validateKey.mockResolvedValue({
                id: 'key-1',
                tenantId: 't1',
                keyType: ApiKeyType.PUBLISHABLE,
                allowedOrigins: ['https://shop.example.com']
            } as never);

            const payload = verify((await resolver.resolve('rai_pub_abc')).token);

            expect(payload).toMatchObject({ allowed_origins: ['https://shop.example.com'] });
        });

        it('then an unknown key is unauthenticated', async () => {
            apiKeys.validateKey.mockResolvedValue(null);
            const error = await resolver.resolve('rai_live_nope').catch((e: BaseException) => e);
            expect((error as BaseException).getStatus()).toBe(HttpStatus.UNAUTHORIZED);
        });

        describe('when the gateway forwards it for a route outside ingestion (US1.4.3)', () => {
            const key = 'rai_live_' + 'k'.repeat(39) + 'Wx9z';

            it.each(['/api/v1/campaigns', '/api/v1/payouts/p1/confirm', '/v1/analytics/kpis', '/api/v1/eventsx'])(
                'then %s is refused with 403 authorization_error pointing at the dashboard token',
                async (uri) => {
                    apiKeys.validateKey.mockResolvedValue({ id: 'key-1', tenantId: 't1', keyType: ApiKeyType.SECRET } as never);

                    const error = (await resolver.resolve(key, { method: 'GET', uri }).catch((e: BaseException) => e)) as BaseException;

                    expect([error.getStatus(), error.getCode()]).toEqual([HttpStatus.FORBIDDEN, 'authorization_error']);
                    expect(error.message).toMatch(/OAuth2 dashboard access token/);
                }
            );

            it('then the refusal is logged with the last four characters of the key only', async () => {
                apiKeys.validateKey.mockResolvedValue({ id: 'key-1', tenantId: 't1', keyType: ApiKeyType.SECRET } as never);

                await resolver.resolve(key, { uri: '/api/v1/users?limit=5' }).catch(() => undefined);

                expect(logger.warn).toHaveBeenCalledWith('API key refused outside ingestion', {
                    tenantId: 't1',
                    keyPrefix: 'Wx9z',
                    keyType: ApiKeyType.SECRET,
                    path: '/api/v1/users'
                });
                expect(JSON.stringify(logger.warn.mock.calls)).not.toContain(key.slice(0, -4));
            });

            it.each(['/api/v1/events', '/api/v1/events/batch', '/v1/sdk/widget-config?campaign=c1', '/api/v1/sdk/resolve-link'])(
                'then %s, an ingestion route, still gets its api_key token',
                async (uri) => {
                    apiKeys.validateKey.mockResolvedValue({ id: 'key-1', tenantId: 't1', keyType: ApiKeyType.SECRET } as never);

                    await expect(resolver.resolve(key, { uri })).resolves.toMatchObject({ claims: { source: 'api_key' } });
                }
            );

            it('then an unknown key is still unauthenticated (401), not refused for its route', async () => {
                apiKeys.validateKey.mockResolvedValue(null);

                const error = (await resolver.resolve(key, { uri: '/api/v1/campaigns' }).catch((e: BaseException) => e)) as BaseException;

                expect(error.getStatus()).toBe(HttpStatus.UNAUTHORIZED);
            });
        });

        it('then a key of a closed tenant is unauthenticated', async () => {
            apiKeys.validateKey.mockResolvedValue({ id: 'key-1', tenantId: 't1', keyType: ApiKeyType.SECRET } as never);
            findTenant.mockResolvedValue({ status: TenantStatus.CLOSED, deletedAt: new Date() });
            const error = await resolver.resolve('rai_live_abc').catch((e: BaseException) => e);
            expect((error as BaseException).getStatus()).toBe(HttpStatus.UNAUTHORIZED);
        });
    });

    /** Product Spec R-ACT-02 (E1 D17): staff sign in through the platform-console client and are never tenant subjects. */
    describe('given a platform-console token (ReferralAI staff)', () => {
        /** A real unsigned JWT body is enough for routing; verification itself is stubbed. */
        const consoleToken = jwt.sign({ client_id: 'platform-console' }, 'routing-only');

        beforeEach(() => stubHydra({ sub: 'staff-1', client_id: 'platform-console', email: 'ops@referralai.io' }));

        it('then it mints a platform token with no tenant, no user and no permissions, and never looks up a membership', async () => {
            const payload = verify((await resolver.resolve(consoleToken)).token);

            expect(payload).toMatchObject({ source: 'platform', tenant_id: null, user_id: null, identity_id: 'staff-1', perms: [] });
            expect(payload.sub).toBe('staff:staff-1');
            expect(findUser).not.toHaveBeenCalled();
        });

        it('then it is verified against the platform-console audience, not the dashboard one', async () => {
            const verifySpy = resolver as unknown as { verifyHydraToken: jest.Mock };

            await resolver.resolve(consoleToken);

            expect(verifySpy.verifyHydraToken).toHaveBeenCalledWith(consoleToken, 'platform-console');
        });

        it('then it is never cached, so a revoked platform grant or an audited access is seen on every request', async () => {
            await resolver.resolve(consoleToken);

            expect(redis.get).not.toHaveBeenCalled();
            expect(redis.set).not.toHaveBeenCalled();
        });

        it('then a token claiming the console client but issued to another is refused', async () => {
            stubHydra({ sub: 'staff-1', client_id: 'frontend-tenant' });

            const error = await resolver.resolve(consoleToken).catch((e: BaseException) => e);

            expect((error as BaseException).getStatus()).toBe(HttpStatus.UNAUTHORIZED);
        });
    });

    /** v5.5 US1.2.13: the token `POST /platform/v1/tenants/{id}/access-token` mints, sent on the ordinary endpoints. */
    describe('given a platform access token', () => {
        const tokens = new InternalTokenService(configWith());
        const access = {
            tenant_id: 't1',
            identity_id: 'staff-1',
            source: 'platform' as const,
            actor: 'super_admin:staff-1',
            perms: [...ALL_PERMISSIONS]
        };
        const accessToken = tokens.issuePlatformAccess('staff:staff-1', access).token;

        it('then no service takes it directly: its audience is the gateway exchange only', () => {
            expect(() => verify(accessToken)).toThrow(/audience/);
        });

        it('then it is valid 15 minutes', () => {
            const payload = jwt.decode(accessToken) as jwt.JwtPayload;
            expect(payload.exp! - payload.iat!).toBe(900);
            expect(payload).toMatchObject({ tenant_id: 't1', source: 'platform', actor: 'super_admin:staff-1' });
        });

        it('then without the platform admin grant it is refused (403) and nothing is audited', async () => {
            authorization.isPlatformAdmin.mockResolvedValue(false);

            const error = await resolver.resolve(accessToken).catch((e: BaseException) => e);

            expect((error as BaseException).getStatus()).toBe(HttpStatus.FORBIDDEN);
            expect(auditLog.record).not.toHaveBeenCalled();
        });

        it('then it becomes a token for that tenant with every permission, valid one minute at most and never cached', async () => {
            const payload = verify((await resolver.resolve(accessToken)).token);

            expect(authorization.isPlatformAdmin).toHaveBeenCalledWith('staff-1');
            expect(payload).toMatchObject({ source: 'super_admin', tenant_id: 't1', user_id: null, identity_id: 'staff-1' });
            expect([...payload.perms].sort()).toEqual([...ALL_PERMISSIONS].sort());
            expect(payload.exp! - payload.iat!).toBeLessThanOrEqual(60);
            expect(redis.set).not.toHaveBeenCalled();
        });

        it.each([
            ['GET', 'super_admin.read'],
            ['PATCH', 'super_admin.write']
        ])('then a %s is written to the tenant audit trail as %s by super_admin:{id}', async (method, action) => {
            await resolver.resolve(accessToken, { method, uri: '/api/v1/tenant/settings' });

            expect(auditLog.record).toHaveBeenCalledWith(prisma, [
                expect.objectContaining({
                    tenantId: 't1',
                    actor: 'super_admin:staff-1',
                    action,
                    targetType: 'tenant',
                    targetId: 't1',
                    after: { method, uri: '/api/v1/tenant/settings' }
                })
            ]);
        });

        it('then a closed tenant authenticates nobody, a Super Admin included', async () => {
            findTenant.mockResolvedValue({ status: TenantStatus.CLOSED, deletedAt: new Date() });

            const error = await resolver.resolve(accessToken).catch((e: BaseException) => e);

            expect((error as BaseException).getStatus()).toBe(HttpStatus.UNAUTHORIZED);
        });

        it('then a token of another key or past its 15 minutes is refused (401)', async () => {
            const forged = jwt.sign(access, generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey, {
                algorithm: 'ES256',
                audience: 'referralai-internal:platform-access',
                issuer: 'referralai-tenant-svc',
                expiresIn: 900
            });
            const error = await resolver.resolve(forged).catch((e: BaseException) => e);
            expect((error as BaseException).getStatus()).toBe(HttpStatus.UNAUTHORIZED);

            jest.useFakeTimers({ now: Date.now() + 16 * 60_000, doNotFake: ['nextTick', 'setImmediate'] });
            const expired = await resolver.resolve(accessToken).catch((e: BaseException) => e);
            jest.useRealTimers();
            expect((expired as BaseException).getStatus()).toBe(HttpStatus.UNAUTHORIZED);
        });
    });

    describe('given a dashboard (Hydra) token', () => {
        it('then it resolves the member and embeds the Keto permission snapshot', async () => {
            stubHydra({ sub: 'kratos-1' });
            findUser.mockResolvedValue({ id: 'u1', tenantId: 't1', email: 'ada@acme.io' });
            authorization.resolvePermissions.mockResolvedValue(['tenant:read', 'campaigns:write']);

            const payload = verify((await resolver.resolve('hydra.jwt.token')).token);

            expect(findUser).toHaveBeenCalledWith(
                expect.objectContaining({ where: { kratosIdentityId: 'kratos-1', deletedAt: null, disabledAt: null } })
            );
            expect(payload).toMatchObject({
                source: 'dashboard',
                user_id: 'u1',
                tenant_id: 't1',
                identity_id: 'kratos-1',
                perms: ['tenant:read', 'campaigns:write']
            });
            expect(payload.sub).toBe('user:u1');
        });

        it('then an identity with no membership gets a tenant-less token (onboarding / invitation acceptance)', async () => {
            stubHydra({ sub: 'kratos-new' });
            findUser.mockResolvedValue(null);

            const payload = verify((await resolver.resolve('hydra.jwt.token')).token);

            expect(payload).toMatchObject({ tenant_id: null, user_id: null, identity_id: 'kratos-new', perms: [] });
            expect(authorization.resolvePermissions).not.toHaveBeenCalled();
        });
    });

    it('serves a repeated user-token exchange from cache without re-resolving', async () => {
        const cached = { token: 't', expiresAt: new Date(Date.now() + 120_000).toISOString(), claims: claims() };
        redis.get.mockResolvedValue(cached as never);

        const resolved = await resolver.resolve('hydra.jwt.token');

        expect(resolved.token).toBe('t');
        expect(resolved.expiresAt).toBeInstanceOf(Date);
        expect(findUser).not.toHaveBeenCalled();
    });

    describe('given a member signs in (US1.2.1 F1, US1.2.4 F1)', () => {
        it('then the exchange is cached no longer than the internal JWT it holds, and indexed under the member', async () => {
            stubHydra({ sub: 'kratos-1' });
            findUser.mockResolvedValue({ id: 'u1', tenantId: 't1', email: 'ada@acme.io' });
            authorization.resolvePermissions.mockResolvedValue([]);

            const resolved = await resolver.resolve('hydra.jwt.token');

            const [cacheKey, , options] = redis.set.mock.calls[0]!;
            const tokenLifetime = Math.round((resolved.expiresAt.getTime() - Date.now()) / 1000);
            expect(cacheKey).toMatch(/^authn:exchange:[0-9a-f]{64}$/);
            expect(options?.ttl).toBeLessThanOrEqual(tokenLifetime - 29);
            expect(redis.addToSet).toHaveBeenCalledWith('t1:authn:exchange:user:u1', cacheKey, options?.ttl);
            expect(redis.addToSet).toHaveBeenCalledWith('t1:authn:exchanges', cacheKey, options?.ttl);
        });

        it('then it opens the token’s session in the index, keyed by the token hash (US1.2.4)', async () => {
            stubHydra({ sub: 'kratos-1' });
            findUser.mockResolvedValue({ id: 'u1', tenantId: 't1', email: 'ada@acme.io', role: 'operator' });
            authorization.resolvePermissions.mockResolvedValue([]);

            await resolver.resolve('hydra.jwt.token');

            expect(sessions.open).toHaveBeenCalledWith(
                expect.objectContaining({ tokenHash: expect.stringMatching(/^[0-9a-f]{64}$/), userId: 'u1', tenantId: 't1', role: 'operator' })
            );
        });

        it('then a token whose session was revoked is refused (US1.2.4 AC2)', async () => {
            stubHydra({ sub: 'kratos-1' });
            findUser.mockResolvedValue({ id: 'u1', tenantId: 't1', email: 'ada@acme.io', role: 'operator' });
            sessions.open.mockResolvedValue('revoked');

            const error = await resolver.resolve('hydra.jwt.token').catch((e: BaseException) => e);

            expect((error as BaseException).getStatus()).toBe(HttpStatus.UNAUTHORIZED);
        });

        it('then a removed member presenting the token of their revoked session is refused, not given a tenant-less token', async () => {
            stubHydra({ sub: 'kratos-1' });
            findUser.mockResolvedValue(null);
            sessions.wasRevoked.mockResolvedValue(true);

            const error = await resolver.resolve('hydra.jwt.token').catch((e: BaseException) => e);

            expect((error as BaseException).getStatus()).toBe(HttpStatus.UNAUTHORIZED);
        });

        it('then a cached exchange whose session is no longer mirrored is resolved again (US1.2.4 AC2)', async () => {
            stubHydra({ sub: 'kratos-1' });
            findUser.mockResolvedValue({ id: 'u1', tenantId: 't1', email: 'ada@acme.io', role: 'operator' });
            authorization.resolvePermissions.mockResolvedValue([]);
            const first = await resolver.resolve('hydra.jwt.token');
            redis.get.mockResolvedValue(first as never);
            sessions.isMirrored.mockResolvedValue(false);
            sessions.open.mockResolvedValue('revoked');

            const error = await resolver.resolve('hydra.jwt.token').catch((e: BaseException) => e);

            expect((error as BaseException).getStatus()).toBe(HttpStatus.UNAUTHORIZED);
        });

        it('then with Redis down the member is still resolved, from Postgres and Keto (US1.2.4 AC3)', async () => {
            stubHydra({ sub: 'kratos-1' });
            findUser.mockResolvedValue({ id: 'u1', tenantId: 't1', email: 'ada@acme.io', role: 'operator' });
            authorization.resolvePermissions.mockResolvedValue(['campaigns:read']);
            redis.get.mockRejectedValue(new Error('ECONNREFUSED'));
            redis.set.mockRejectedValue(new Error('ECONNREFUSED'));

            const payload = verify((await resolver.resolve('hydra.jwt.token')).token);

            expect(payload).toMatchObject({ user_id: 'u1', tenant_id: 't1', perms: ['campaigns:read'] });
        });

        it('then an invitee (no membership) is cached but indexed under nobody', async () => {
            stubHydra({ sub: 'kratos-new' });
            findUser.mockResolvedValue(null);

            await resolver.resolve('hydra.jwt.token');

            expect(redis.set).toHaveBeenCalled();
            expect(redis.addToSet).not.toHaveBeenCalled();
        });
    });

    describe('given a tenant is deleted', () => {
        it('then every cached exchange carrying that tenant is dropped', async () => {
            redis.takeSet.mockResolvedValue(['authn:exchange:ccc']);

            await expect(resolver.forgetTenant('t1')).resolves.toBe(1);

            expect(redis.takeSet).toHaveBeenCalledWith('t1:authn:exchanges');
            expect(redis.del).toHaveBeenCalledWith('authn:exchange:ccc', false);
        });
    });

    describe('given a member is removed or their role changes', () => {
        it('then every cached exchange of theirs is dropped, so the next request resolves them again', async () => {
            redis.takeSet.mockResolvedValue(['authn:exchange:aaa', 'authn:exchange:bbb']);

            await expect(resolver.forgetUser('t1', 'u1')).resolves.toBe(2);

            expect(redis.takeSet).toHaveBeenCalledWith('t1:authn:exchange:user:u1');
            expect(redis.del).toHaveBeenCalledWith('authn:exchange:aaa', false);
            expect(redis.del).toHaveBeenCalledWith('authn:exchange:bbb', false);
        });
    });

    it('never serves an API key from the exchange cache — its own cache is what revocation clears', async () => {
        redis.get.mockResolvedValue({ token: 'stale', expiresAt: new Date(Date.now() + 120_000).toISOString(), claims: claims() } as never);
        apiKeys.validateKey.mockResolvedValue(null);

        await expect(resolver.resolve('rai_live_revoked')).rejects.toBeInstanceOf(BaseException);
        expect(apiKeys.validateKey).toHaveBeenCalledWith('rai_live_revoked');
    });
});

describe('IdentityGatewayController', () => {
    const credentials = mock<CredentialResolverService>();
    const controller = new IdentityGatewayController(credentials, new InternalTokenService(configWith()));
    const response = { setHeader: jest.fn() };

    const call = (headers: Record<string, string | undefined>, caller: TokenExchangeCaller | undefined) =>
        controller.validateToken(headers, { tokenExchangeCaller: caller } as never, response as never);

    beforeEach(() => {
        credentials.resolve.mockReset();
        response.setHeader.mockReset();
    });

    describe('given the gateway exchanged a credential', () => {
        it('then it reads the credential from the forwarded Authorization header', async () => {
            credentials.resolve.mockResolvedValue({ token: 'internal.jwt', expiresAt: new Date(), claims: claims() });

            const body = await call({ authorization: 'Bearer hydra.jwt' }, 'gateway');

            expect(credentials.resolve).toHaveBeenCalledWith('hydra.jwt', expect.any(Object));
            expect(body.token).toBe('internal.jwt');
        });

        it('then it forwards the original method and path', async () => {
            credentials.resolve.mockResolvedValue({ token: 'internal.jwt', expiresAt: new Date(), claims: claims() });

            await call({ authorization: 'Bearer hydra.jwt', 'x-forwarded-method': 'GET', 'x-forwarded-uri': '/api/v1/users' }, 'gateway');

            expect(credentials.resolve).toHaveBeenCalledWith('hydra.jwt', { method: 'GET', uri: '/api/v1/users' });
        });

        it('then it returns the internal JWT in the Authorization header for Traefik forwardAuth', async () => {
            credentials.resolve.mockResolvedValue({ token: 'internal.jwt', expiresAt: new Date(), claims: claims() });

            await call({ authorization: 'Bearer hydra.jwt' }, 'gateway');

            expect(response.setHeader).toHaveBeenCalledWith('Authorization', 'Bearer internal.jwt');
        });

        it('then a call carrying no credential at all is refused', async () => {
            const error = await call({}, 'gateway').catch((e: BaseException) => e);

            expect((error as BaseException).getStatus()).toBe(HttpStatus.UNAUTHORIZED);
            expect(credentials.resolve).not.toHaveBeenCalled();
        });
    });

    describe('given a service exchanged a credential', () => {
        it('then it reads the credential from X-Api-Key', async () => {
            credentials.resolve.mockResolvedValue({ token: 'internal.jwt', expiresAt: new Date(), claims: claims() });

            await call({ 'x-api-key': 'rai_live_abc', authorization: 'Bearer the.service.token' }, 'service');

            expect(credentials.resolve).toHaveBeenCalledWith('rai_live_abc', expect.any(Object));
        });

        /**
         * The reason the bearer fallback is not shared between the two paths. A service caller's
         * `Authorization` is its *own* token; falling back to it would exchange the service's identity
         * as though it were a tenant's credential.
         */
        it('then it never falls back to the bearer, which is the service own token', async () => {
            const error = await call({ authorization: 'Bearer the.service.token' }, 'service').catch((e: BaseException) => e);

            expect((error as BaseException).getStatus()).toBe(HttpStatus.UNAUTHORIZED);
            expect(credentials.resolve).not.toHaveBeenCalled();
        });
    });
});

/**
 * Who may exchange a credential. Two callers with two different proofs, because the endpoint has two
 * legitimate ones: Traefik's forwardAuth and Event Ingestion, which Architecture §12.1 lists "the
 * Tenant token call" against and which is the one service that receives API keys (R-SDK-07).
 */
describe('TokenExchangeCallerGuard', () => {
    const authorization = mock<AuthorizationService>();

    /** Stubs out passport, so the capability decision is what these tests measure. */
    class TestableGuard extends TokenExchangeCallerGuard {
        constructor(private readonly principal: Partial<IAuthenticatedUser> | undefined) {
            super(configWith() as never, authorization, loggerStub() as never);
        }

        protected override authenticate(context: ExecutionContext): Promise<void> {
            if (!this.principal) {
                return Promise.reject(new BaseException('authentication_error', 'Unauthorized', HttpStatus.UNAUTHORIZED));
            }
            context.switchToHttp().getRequest<{ user?: unknown }>().user = this.principal;
            return Promise.resolve();
        }
    }

    const contextFor = (headers: Record<string, string | undefined>) => {
        const request: Record<string, unknown> = { headers };
        return {
            switchToHttp: () => ({ getRequest: () => request }),
            getHandler: () => undefined,
            getClass: () => undefined
        } as unknown as ExecutionContext & { __request: Record<string, unknown> };
    };

    beforeEach(() => authorization.serviceHas.mockReset());

    describe('given the gateway secret', () => {
        it('then the call is allowed and marked as the gateway', async () => {
            const context = contextFor({ 'x-gateway-secret': GATEWAY_SECRET });

            await expect(new TestableGuard(undefined).canActivate(context)).resolves.toBe(true);
            expect(context.switchToHttp().getRequest<{ tokenExchangeCaller?: string }>().tokenExchangeCaller).toBe('gateway');
        });

        it('then a wrong or truncated secret is refused without consulting Keto', async () => {
            for (const secret of ['wrong', `${GATEWAY_SECRET}x`, '']) {
                const error = await new TestableGuard(undefined)
                    .canActivate(contextFor({ 'x-gateway-secret': secret }))
                    .catch((e: BaseException) => e);
                expect((error as BaseException).getStatus()).toBe(HttpStatus.UNAUTHORIZED);
            }
            expect(authorization.serviceHas).not.toHaveBeenCalled();
        });
    });

    describe('given a service token instead', () => {
        it('then a service holding token_exchange.call is allowed and marked as a service', async () => {
            authorization.serviceHas.mockResolvedValue(true);
            const context = contextFor({ authorization: 'Bearer svc.jwt' });

            await expect(new TestableGuard({ isServiceToken: true, clientId: 'ingestion-svc' }).canActivate(context)).resolves.toBe(true);
            expect(authorization.serviceHas).toHaveBeenCalledWith('ingestion-svc', ServiceCapability.TOKEN_EXCHANGE_CALL);
            expect(context.switchToHttp().getRequest<{ tokenExchangeCaller?: string }>().tokenExchangeCaller).toBe('service');
        });

        /** Deny-by-default: holding a valid service token is not the same as being allowed to mint JWTs. */
        it('then a service without the capability is refused with 403', async () => {
            authorization.serviceHas.mockResolvedValue(false);

            const error = await new TestableGuard({ isServiceToken: true, clientId: 'analytics-svc' })
                .canActivate(contextFor({ authorization: 'Bearer svc.jwt' }))
                .catch((e: BaseException) => e);

            expect((error as BaseException).getStatus()).toBe(HttpStatus.FORBIDDEN);
        });

        it('then a human token is refused, however well authenticated', async () => {
            const error = await new TestableGuard({ isServiceToken: false, userId: 'user-1' })
                .canActivate(contextFor({ authorization: 'Bearer human.jwt' }))
                .catch((e: BaseException) => e);

            expect((error as BaseException).getStatus()).toBe(HttpStatus.UNAUTHORIZED);
            expect(authorization.serviceHas).not.toHaveBeenCalled();
        });

        it('then no credential of any kind is refused', async () => {
            const error = await new TestableGuard(undefined).canActivate(contextFor({})).catch((e: BaseException) => e);

            expect((error as BaseException).getStatus()).toBe(HttpStatus.UNAUTHORIZED);
        });
    });
});
