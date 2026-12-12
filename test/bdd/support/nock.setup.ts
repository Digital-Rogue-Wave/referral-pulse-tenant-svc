/**
 * nock Interceptors for BDD Tests
 *
 * All external HTTP dependencies are mocked here:
 *  - Internal JWKS (tenant-service's own key, as every service fetches it) — the test EC public key
 *  - Hydra JWKS — the test RSA public key (client-credentials tokens)
 *  - Keto read API — `/relation-tuples/check/openapi` answers { allowed: true } by default
 *  - Kratos admin — identities registered per scenario with `stubKratosIdentity`; every member just signed in unless
 *    `lastSignedIn` says otherwise
 *  - Nango — see nango.fake.ts
 *
 * Stripe is mocked per-scenario via billing.steps.ts.
 */

import { randomUUID } from 'crypto';

import nock from 'nock';

import { buildHydraJwks, buildInternalJwks } from './jwt.helper';
import { setupNango } from './nango.fake';

const HYDRA_BASE = 'http://localhost:4444';
const INTERNAL_JWKS_BASE = 'http://localhost:5002';
const KETO_READ_BASE = 'http://localhost:4466';
const KRATOS_ADMIN_BASE = 'http://localhost:4434';
const KETO_CHECK_PATH = '/relation-tuples/check/openapi';

let jwksScope: nock.Scope;
let ketoScope: nock.Scope;
const deniedSubjects = new Set<string>();

interface KetoCheck {
    namespace: string;
    object: string;
    relation: string;
    subject_id: string;
}

/** Subjects whose Keto answers come from their own tuples (`namespace:relation` on an object) instead of allow-all. */
const tuplesBySubject = new Map<string, { object: string; permissions: ReadonlySet<string> }[]>();
/** Every check Keto received for a subject with tuples, in order. */
const checksBySubject = new Map<string, KetoCheck[]>();

function answerCheck(check: KetoCheck): boolean {
    const tuples = tuplesBySubject.get(check.subject_id);
    if (!tuples) {
        return !deniedSubjects.has(check.subject_id);
    }
    checksBySubject.get(check.subject_id)!.push(check);
    return tuples.some(({ object, permissions }) => check.object === object && permissions.has(`${check.namespace}:${check.relation}`));
}

/**
 * Register all persistent nock interceptors.
 * Call once from BeforeAll.
 */
export function setupNock(): void {
    // Allow outgoing connections nock doesn't intercept (e.g. Prisma TCP, Redis), but BLOCK Stripe and the
    // Ory ports so an unmocked call fails fast instead of reaching a real service.
    nock.enableNetConnect(/^(?!localhost:4444|localhost:4466|localhost:4434|localhost:5002|api\.stripe\.com).*$/);

    // ── JWKS (persisted — jwks-rsa fetches on every token when the cache is off) ──
    jwksScope = nock(HYDRA_BASE).persist().get('/.well-known/jwks.json').reply(200, buildHydraJwks());
    nock(INTERNAL_JWKS_BASE).persist().get('/.well-known/jwks.json').reply(200, buildInternalJwks());

    // ── Keto permission check (allow everything except the subjects a scenario denies) ──
    ketoScope = nock(KETO_READ_BASE)
        .persist()
        .post(KETO_CHECK_PATH)
        .reply(200, (_uri, body) => ({ allowed: answerCheck(body as KetoCheck) }));

    setupKratosAdmin();
    setupNango();
}

/**
 * Keto holds exactly these tuples for the subject on one object (the tenant): every other check is denied. Use a
 * fresh subject per scenario: decisions are cached in Redis.
 */
export function setKetoTuples(subjectId: string, object: string, permissions: readonly string[]): void {
    tuplesBySubject.set(subjectId, [{ object, permissions: new Set(permissions) }]);
    checksBySubject.set(subjectId, []);
}

/** Back to the default allow-all answer for the subject, for subjects other scenarios share (e.g. a service client id). */
export function clearKetoTuples(subjectId: string): void {
    tuplesBySubject.delete(subjectId);
    checksBySubject.delete(subjectId);
}

/** Keto also holds these tuples for the subject on another object (after `setKetoTuples`), e.g. a service capability. */
export function addKetoTuples(subjectId: string, object: string, permissions: readonly string[]): void {
    const held = tuplesBySubject.get(subjectId) ?? [];
    tuplesBySubject.set(subjectId, [...held, { object, permissions: new Set(permissions) }]);
    if (!checksBySubject.has(subjectId)) {
        checksBySubject.set(subjectId, []);
    }
}

/** The checks Keto received for a subject given tuples with `setKetoTuples`. */
export function ketoChecksFor(subjectId: string): readonly KetoCheck[] {
    return checksBySubject.get(subjectId) ?? [];
}

/**
 * Remove all interceptors. Call from AfterAll.
 */
export function teardownNock(): void {
    nock.cleanAll();
    nock.enableNetConnect();
}

/**
 * Make Keto deny every check for this subject (e.g. `user:{id}`). nock answers with the first matching
 * interceptor, so a later `.once()` deny never wins over the persisted allow; the allow consults this set
 * instead. Use a fresh subject per run: decisions are cached in Redis.
 */
export function denyKetoFor(subjectId: string): void {
    deniedSubjects.add(subjectId);
}

/** Expect Kratos to be asked to end every session of this identity; `isDone()` on the scope tells whether it was. */
export function expectKratosSessionRevocation(identityId: string): nock.Scope {
    return nock(KRATOS_ADMIN_BASE).delete(`/admin/identities/${identityId}/sessions`).reply(204);
}

/** Make Kratos (the credential authority) know an identity with this email. */
export function stubKratosIdentity(identityId: string, email: string): void {
    nock(KRATOS_ADMIN_BASE).persist().get(`/admin/identities/${identityId}`).reply(200, { id: identityId, schema_id: 'default', traits: { email } });
}

/** Minutes since an identity's latest sign-in, and its assurance level; by default it just signed in with a second factor. */
const sessions = new Map<string, { minutesAgo: number; aal: string }>();

export function lastSignedIn(identityId: string, minutesAgo: number, aal = 'aal2'): void {
    sessions.set(identityId, { minutesAgo, aal });
}

function activeSessions(uri: string): object[] {
    const identityId = decodeURIComponent(uri.split('/')[3]!);
    const { minutesAgo, aal } = sessions.get(identityId) ?? { minutesAgo: 0, aal: 'aal2' };
    return [
        {
            id: `session-${identityId}`,
            active: true,
            authenticated_at: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
            authenticator_assurance_level: aal
        }
    ];
}

interface SetupLink {
    identityId: string;
    expiresIn: string;
    link: string;
}

const setupLinks: SetupLink[] = [];
const identityByEmail = new Map<string, string>();

/** The account-setup links Kratos made for this address, oldest first. */
export const setupLinksOf = (email: string): SetupLink[] => setupLinks.filter(({ identityId }) => identityId === identityByEmail.get(email));

/** A scenario starts with no address known from an earlier one. */
export function forgetSetupIdentities(): void {
    identityByEmail.clear();
    setupLinks.length = 0;
}

/** Kratos lists the sessions of any identity, creates one identity per address (409 for a known one) and recovery links. */
function setupKratosAdmin(): void {
    const admin = nock(KRATOS_ADMIN_BASE).persist();
    admin
        .get(/^\/admin\/identities\/[^/]+\/sessions/)
        .query({ active: 'true' })
        .reply(200, (uri) => activeSessions(uri));
    admin.post('/admin/identities').reply((_uri, body) => {
        const { email } = (body as { traits: { email: string } }).traits;
        if (identityByEmail.has(email)) {
            return [409, { error: { code: 409 } }];
        }
        const id = randomUUID();
        identityByEmail.set(email, id);
        return [201, { id, schema_id: 'default', traits: { email } }];
    });
    admin.post('/admin/recovery/link').reply(200, (_uri, body) => {
        const asked = body as { identity_id: string; expires_in: string };
        const link = `https://auth.bdd.example/self-service/recovery?token=${randomUUID()}`;
        setupLinks.push({ identityId: asked.identity_id, expiresIn: asked.expires_in, link });
        return { recovery_link: link, expires_at: new Date(Date.now() + parseInt(asked.expires_in, 10) * 3_600_000).toISOString() };
    });
}

export { jwksScope, ketoScope };
