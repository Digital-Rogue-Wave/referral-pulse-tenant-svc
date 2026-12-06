/**
 * JWT Helper for BDD tests
 *
 * Two throw-away key pairs are generated once per run:
 * - an EC P-256 key standing in for tenant-service's internal-JWT signing key (INTERNAL_JWT_PRIVATE_KEY is
 *   set from it before the app boots, and nock serves its public half at AUTH_INTERNAL_JWKS_URI) — every
 *   dashboard request is authenticated with an internal JWT, exactly as behind the gateway;
 * - an RSA key standing in for Ory Hydra, used only for client-credentials (service) tokens.
 *
 * The real JwtStrategy/jwks-rsa validates both, so no guard is mocked.
 */

import * as crypto from 'crypto';
import * as jwt from 'jsonwebtoken';

import { ALL_PERMISSIONS } from '../../../src/common/auth/authz/permission-catalog';

// ─── Keys (generated once per test run) ───────────────────────────────────────

const internalKey = crypto.generateKeyPairSync('ec', {
    namedCurve: 'P-256',
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
});
const hydraKey = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
});

const INTERNAL_KID = 'bdd-internal-key-1';
const HYDRA_KID = 'bdd-hydra-key-1';
const INTERNAL_ISSUER = 'referralai-tenant-svc';
const INTERNAL_AUDIENCE = 'referralai-internal';
const HYDRA_ISSUER = 'http://localhost:4444/';
const HYDRA_AUDIENCE = 'test-audience';

/** The default tenant's Owner, seeded by the hooks so membership-aware services find an acting user. */
export const BDD_OWNER = { userId: 'user-bdd-001', kratosIdentityId: 'kratos-bdd-owner', email: 'owner-bdd@acme.com' } as const;

/** Base64 PEM for INTERNAL_JWT_PRIVATE_KEY — the app signs with the same key the tests do. */
export const internalPrivateKeyBase64 = Buffer.from(internalKey.privateKey).toString('base64');

// ─── JWKS exports ─────────────────────────────────────────────────────────────

const jwksFor = (publicKeyPem: string, kid: string, alg: string): { keys: object[] } => ({
    keys: [{ ...(crypto.createPublicKey(publicKeyPem).export({ format: 'jwk' }) as Record<string, unknown>), alg, use: 'sig', kid }]
});

/** The `kid` tenant-service itself puts on the tokens it mints: the key's RFC 7638 thumbprint (InternalTokenService). */
function thumbprintKid(publicKeyPem: string): string {
    const { crv, kty, x, y } = crypto.createPublicKey(publicKeyPem).export({ format: 'jwk' }) as Record<string, string>;
    return crypto.createHash('sha256').update(JSON.stringify({ crv, kty, x, y })).digest('base64url');
}

/**
 * The same key under both `kid`s: the tests' own tokens use INTERNAL_KID, the tokens the app mints in an exchange use
 * the thumbprint, and every service must verify both.
 */
export const buildInternalJwks = (): { keys: object[] } => ({
    keys: [
        ...jwksFor(internalKey.publicKey, INTERNAL_KID, 'ES256').keys,
        ...jwksFor(internalKey.publicKey, thumbprintKid(internalKey.publicKey), 'ES256').keys
    ]
});
export const buildHydraJwks = (): { keys: object[] } => jwksFor(hydraKey.publicKey, HYDRA_KID, 'RS256');

// ─── Token factories ──────────────────────────────────────────────────────────

interface InternalClaims {
    tenant_id: string | null;
    user_id: string | null;
    identity_id: string | null;
    email: string | null;
    perms: string[];
    source?: 'dashboard' | 'platform';
}

function signInternal(claims: InternalClaims, expiresInSeconds = 3600): string {
    const subject =
        claims.source === 'platform' ? `staff:${claims.identity_id}` : claims.user_id ? `user:${claims.user_id}` : `identity:${claims.identity_id}`;
    return jwt.sign({ source: 'dashboard', key_type: null, key_id: null, ...claims }, internalKey.privateKey, {
        algorithm: 'ES256',
        keyid: INTERNAL_KID,
        issuer: INTERNAL_ISSUER,
        audience: INTERNAL_AUDIENCE,
        subject,
        expiresIn: expiresInSeconds
    });
}

/**
 * The internal JWT a dashboard user of the tenant receives from the gateway. Defaults to the seeded
 * Owner with the full permission snapshot; high-risk permissions are still re-checked against Keto (nock).
 */
export function makeActiveUserToken(tenantId: string, userId: string = BDD_OWNER.userId, perms: string[] = [...ALL_PERMISSIONS]): string {
    return signInternal({ tenant_id: tenantId, user_id: userId, identity_id: BDD_OWNER.kratosIdentityId, email: null, perms });
}

/** The internal JWT the gateway mints for a secret API key (`source: api_key`, no perms), as US1.2.2 exchanges it. */
export function makeApiKeyToken(tenantId: string, keyId = 'key-bdd-secret'): string {
    return jwt.sign(
        { tenant_id: tenantId, user_id: null, identity_id: null, email: null, source: 'api_key', key_type: 'secret', key_id: keyId, perms: [] },
        internalKey.privateKey,
        {
            algorithm: 'ES256',
            keyid: INTERNAL_KID,
            issuer: INTERNAL_ISSUER,
            audience: INTERNAL_AUDIENCE,
            subject: `api_key:${keyId}`,
            expiresIn: 3600
        }
    );
}

/** BDD's ReferralAI staff identity (E1 D17): never a tenant user. */
export const BDD_STAFF_IDENTITY = 'kratos-bdd-staff';

/**
 * What the gateway mints for a platform-console sign-in (Product Spec R-ACT-02, E1 D17): no tenant, no user, no perms.
 * Platform routes still need the live Keto grant on `staff:{identity}` (nock answers allowed by default).
 */
export function makePlatformToken(identityId: string = BDD_STAFF_IDENTITY): string {
    return signInternal({ tenant_id: null, user_id: null, identity_id: identityId, email: null, perms: [], source: 'platform' });
}

/** An Ory identity with no membership yet (an invitee): no tenant, no permissions — tenant-optional routes only. */
export function makeInviteeToken(email: string, kratosId = 'kratos-invitee-bdd'): string {
    return signInternal({ tenant_id: null, user_id: null, identity_id: kratosId, email, perms: [] });
}

/** An internal JWT that has already expired. */
export function makeExpiredToken(tenantId: string): string {
    const now = Math.floor(Date.now() / 1000);
    return jwt.sign(
        {
            source: 'dashboard',
            tenant_id: tenantId,
            user_id: 'user-expired-001',
            identity_id: null,
            email: null,
            key_type: null,
            key_id: null,
            perms: [],
            iat: now - 7200,
            exp: now - 3600
        },
        internalKey.privateKey,
        { algorithm: 'ES256', keyid: INTERNAL_KID, issuer: INTERNAL_ISSUER, audience: INTERNAL_AUDIENCE }
    );
}

/**
 * The access token Ory Hydra gives the dashboard after a Kratos sign-in (authorization-code flow): `sub` is the
 * Kratos identity, the audience the dashboard client's. This is what the gateway hands to the token exchange.
 */
export function makeHydraUserToken(kratosIdentityId: string, expiresInSeconds = 900): string {
    return jwt.sign({}, hydraKey.privateKey, {
        algorithm: 'RS256',
        keyid: HYDRA_KID,
        issuer: HYDRA_ISSUER,
        audience: HYDRA_AUDIENCE,
        subject: kratosIdentityId,
        expiresIn: expiresInSeconds
    });
}

/**
 * The access token Ory Hydra gives the platform console after a staff sign-in (E1 D17): its own client and audience,
 * `sub` the staff Kratos identity. The exchange turns it into a platform token, or a Super Admin token with `X-RefRev-Tenant`.
 */
export function makePlatformConsoleHydraToken(staffIdentityId: string, expiresInSeconds = 900): string {
    return jwt.sign({ client_id: 'platform-console' }, hydraKey.privateKey, {
        algorithm: 'RS256',
        keyid: HYDRA_KID,
        issuer: HYDRA_ISSUER,
        audience: 'platform-console',
        subject: staffIdentityId,
        expiresIn: expiresInSeconds
    });
}

/** The same token with one payload claim changed after signing: the signature no longer matches. */
export function tamperPayload(token: string, claim: string, value: unknown): string {
    const [header, payload, signature] = token.split('.');
    const claims = JSON.parse(Buffer.from(payload!, 'base64url').toString('utf8')) as Record<string, unknown>;
    claims[claim] = value;
    return [header, Buffer.from(JSON.stringify(claims)).toString('base64url'), signature].join('.');
}

/** A Hydra client-credentials token — a service calling tenant-service on the mesh (tenant-less by design). */
export function makeServiceToken(clientId = 'svc-bdd-client'): string {
    return jwt.sign({ client_id: clientId }, hydraKey.privateKey, {
        algorithm: 'RS256',
        keyid: HYDRA_KID,
        issuer: HYDRA_ISSUER,
        audience: HYDRA_AUDIENCE,
        subject: clientId,
        expiresIn: 3600
    });
}
