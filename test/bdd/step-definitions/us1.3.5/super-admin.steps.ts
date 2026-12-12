/**
 * US1.3.5 — Super Admins (E1 D17), production support with permanent full access (v5.3 Product Spec R-ACT-02, API
 * §3.17). A fresh tenant with an Owner and two fresh staff identities per scenario; the staff hold only
 * `platform:referralai#admin` in the stand-in Keto. Tenant, member and audit rows are removed afterwards.
 */

import { After, DataTable, Given, Then, When } from '@cucumber/cucumber';
import assert from 'assert';
import * as jwt from 'jsonwebtoken';
import type { Response } from 'supertest';
import { ulid } from 'ulid';

import { membershipTuple, tenantGrantTuples } from '../../../../src/common/auth/authz/keto-tuples';
import { ALL_PERMISSIONS } from '../../../../src/common/auth/authz/permission-catalog';
import { RoleEnum } from '../../../../src/common/enums/role.enum';
import { cleanupTenant, createActiveTenant, ensureMember, fixturesPrisma, purgeAuditRows } from '../../support/db.fixtures';
import { makeActiveUserToken, makeHydraUserToken, makePlatformConsoleHydraToken } from '../../support/jwt.helper';
import { ketoChecksFor, lastSignedIn, setKetoTuples } from '../../support/nock.setup';
import type { BddWorldInterface } from '../../support/world';

type Admin = 'first' | 'second';

interface Scene {
    tenantId: string;
    ownerId: string;
    staff: Record<Admin, string>;
}

let scene: Scene | null = null;
let accessToken = '';

After({ tags: '@super-admin' }, async function () {
    if (scene) {
        await fixturesPrisma.eventOutbox.deleteMany({ where: { tenantId: scene.tenantId } });
        await purgeAuditRows([scene.tenantId]);
        await fixturesPrisma.userRole.deleteMany({ where: { userId: scene.ownerId } });
        await fixturesPrisma.user.deleteMany({ where: { tenantId: scene.tenantId } });
        await cleanupTenant(scene.tenantId);
    }
    scene = null;
    accessToken = '';
});

function theScene(): Scene {
    assert.ok(scene, 'No tenant and Super Admins in this scenario');
    return scene;
}

function gateway(world: BddWorldInterface, token: string) {
    return world
        .agent()
        .get('/internal/validate-token')
        .set('X-Gateway-Secret', process.env['GATEWAY_SHARED_SECRET']!)
        .set('Authorization', `Bearer ${token}`);
}

/** The platform console's two steps (v5.5 US1.2.13): sign in, then ask for the tenant's platform access token. */
async function askAccess(world: BddWorldInterface, admin: Admin): Promise<Response> {
    const signIn = await gateway(world, makePlatformConsoleHydraToken(theScene().staff[admin]));
    if (signIn.status !== 200) {
        return signIn;
    }
    return world
        .agent()
        .post(`/api/platform/v1/tenants/${theScene().tenantId}/access-token`)
        .set('Authorization', `Bearer ${(signIn.body as { token: string }).token}`)
        .set('Idempotency-Key', `us1213-${ulid()}`);
}

/** The gateway exchanges that token on every tenant request, as Traefik forwardAuth calls it. */
const exchange = (world: BddWorldInterface, token: string, method: string, uri: string) =>
    gateway(world, token).set('X-Forwarded-Method', method).set('X-Forwarded-Uri', uri);

// ─── Given / When ────────────────────────────────────────────────────────────

Given('a tenant with an Owner, and two Super Admins on the platform console', async function () {
    const tenantId = ulid();
    const ownerId = ulid();
    await createActiveTenant(tenantId);
    await ensureMember({
        tenantId,
        userId: ownerId,
        kratosIdentityId: `kratos-us135-${ownerId.toLowerCase()}`,
        email: `us135-${ownerId.toLowerCase()}@acme.com`,
        role: RoleEnum.OWNER
    });
    const staff: Record<Admin, string> = {
        first: `kratos-us135-staff-${ulid().toLowerCase()}`,
        second: `kratos-us135-staff-${ulid().toLowerCase()}`
    };
    for (const identity of Object.values(staff)) {
        setKetoTuples(`staff:${identity}`, 'referralai', ['platform:admin']);
    }
    scene = { tenantId, ownerId, staff };
});

Given(/^the (first|second) Super Admin loses the platform admin grant$/, function (admin: Admin) {
    setKetoTuples(`staff:${theScene().staff[admin]}`, 'referralai', []);
});

When(
    /^the (first|second) Super Admin calls (GET|POST|PATCH|PUT|DELETE) "([^"]+)" on the tenant$/,
    async function (this: BddWorldInterface, admin: Admin, method: string, uri: string) {
        const access = await askAccess(this, admin);
        this.response = access.status === 200 ? await exchange(this, (access.body as { token: string }).token, method, uri) : access;
    }
);

When('the first Super Admin asks for an access token for the tenant', async function (this: BddWorldInterface) {
    this.response = await askAccess(this, 'first');
    accessToken = (this.response.body as { token?: string }).token ?? accessToken;
});

Given('the first Super Admin signed in without a second factor', function () {
    lastSignedIn(theScene().staff.first, 0, 'aal1');
});

When('the tenant is closed', async function () {
    await fixturesPrisma.tenant.update({ where: { id: theScene().tenantId }, data: { status: 'closed' } });
});

When('the trial of the tenant is locked', async function () {
    await fixturesPrisma.tenant.update({ where: { id: theScene().tenantId }, data: { planState: 'trial_locked', trialLockedAt: new Date() } });
});

When(/^that access token is used for (GET|POST) "([^"]+)"$/, async function (this: BddWorldInterface, method: string, uri: string) {
    this.response = await exchange(this, accessToken, method, uri);
});

When('that access token is sent to tenant-service without the gateway', async function (this: BddWorldInterface) {
    this.response = await this.agent().get('/api/v1/users').set('Authorization', `Bearer ${accessToken}`);
});

When('the first Super Admin signs in through the tenant dashboard client', async function (this: BddWorldInterface) {
    const response = await this.agent()
        .get('/internal/validate-token')
        .set('X-Gateway-Secret', process.env['GATEWAY_SHARED_SECRET']!)
        .set('Authorization', `Bearer ${makeHydraUserToken(theScene().staff.first)}`);
    assert.strictEqual(response.status, 200, `Dashboard sign-in failed: ${JSON.stringify(response.body)}`);
    const claims = jwt.decode((response.body as { token: string }).token) as { tenant_id: string | null };
    assert.strictEqual(claims.tenant_id, null, 'A Super Admin signing in to the dashboard landed in a tenant');
});

// ─── Then ────────────────────────────────────────────────────────────────────

Then('it is a 15-minute token carrying the tenant and the Super Admin as actor', function (this: BddWorldInterface) {
    assert.strictEqual(this.response!.status, 200, JSON.stringify(this.response!.body));
    const claims = jwt.decode(accessToken) as { tenant_id: string; actor: string; source: string; iat: number; exp: number };
    assert.deepStrictEqual(
        [claims.tenant_id, claims.actor, claims.source, claims.exp - claims.iat],
        [theScene().tenantId, `super_admin:${theScene().staff.first}`, 'platform', 900]
    );
    assert.strictEqual(Date.parse((this.response!.body as { expires_at: string }).expires_at), claims.exp * 1000);
});

Then('platform.access_granted is queued for the tenant, naming the Super Admin and the end of the token', async function () {
    const rows = await fixturesPrisma.eventOutbox.findMany({ where: { tenantId: theScene().tenantId, eventType: 'platform.access_granted' } });
    const [granted, ...more] = rows.map((row) => (row.payload as { properties: Record<string, unknown> }).properties);
    assert.strictEqual(more.length, 0);
    assert.strictEqual(granted?.['super_admin_id'], theScene().staff.first);
    assert.strictEqual(Date.parse(String(granted?.['expires_at'])), (jwt.decode(accessToken) as { exp: number }).exp * 1000);
});

Then(
    'the gateway answers with a Super Admin token for the tenant holding every permission, valid at most one minute',
    function (this: BddWorldInterface) {
        assert.strictEqual(this.response!.status, 200, JSON.stringify(this.response!.body));
        const claims = jwt.decode((this.response!.body as { token: string }).token) as {
            source: string;
            tenant_id: string;
            perms: string[];
            iat: number;
            exp: number;
        };
        assert.strictEqual(claims.source, 'super_admin');
        assert.strictEqual(claims.tenant_id, theScene().tenantId);
        assert.deepStrictEqual([...claims.perms].sort(), [...ALL_PERMISSIONS].sort());
        assert.ok(claims.exp - claims.iat <= 60, `Lifetime ${claims.exp - claims.iat}s`);
    }
);

Then("that token lists the tenant's users", async function (this: BddWorldInterface) {
    const token = (this.response!.body as { token: string }).token;
    const response = await this.agent().get('/api/v1/users').set('Authorization', `Bearer ${token}`);
    assert.strictEqual(response.status, 200, JSON.stringify(response.body));
    const body = response.body as { data?: { id: string }[] };
    assert.deepStrictEqual(
        (body.data ?? []).map(({ id }) => id),
        [theScene().ownerId]
    );
});

Then("the tenant's audit log holds these calls", async function (table: DataTable) {
    const { tenantId, staff } = theScene();
    const rows = await fixturesPrisma.auditLog.findMany({
        where: { tenantId, action: { startsWith: 'super_admin.' } },
        orderBy: { occurredAt: 'asc' }
    });
    assert.deepStrictEqual(
        rows.map((row) => {
            const after = row.after as { method?: string; uri?: string } | null;
            return { action: row.action, actor: row.actor, method: after?.method, uri: after?.uri };
        }),
        table.hashes().map((row) => ({
            action: row['action'],
            actor: `super_admin:${staff[row['actor'] as Admin]}`,
            method: row['method'],
            uri: row['uri']
        }))
    );
});

Then("the tenant's audit log holds no row", async function () {
    assert.strictEqual(await fixturesPrisma.auditLog.count({ where: { tenantId: theScene().tenantId } }), 0);
});

Then('every Keto question about a Super Admin was asked in the platform namespace', function () {
    const asked = Object.values(theScene().staff).flatMap((identity) => ketoChecksFor(`staff:${identity}`));
    assert.ok(asked.length > 0, 'No Keto question was asked about a Super Admin');
    assert.deepStrictEqual(
        [...new Set(asked.map(({ namespace, object, relation }) => `${namespace}:${object}#${relation}`))],
        ['platform:referralai#admin']
    );
});

Then('no tuple tenant-service writes for the tenant has a Super Admin subject', function () {
    const { tenantId, ownerId } = theScene();
    const tuples = [...tenantGrantTuples(tenantId), ...Object.values(RoleEnum).map((role) => membershipTuple(tenantId, role, ownerId))];
    const subjects = tuples.map((tuple) =>
        JSON.stringify((tuple as { subject_id?: string }).subject_id ?? (tuple as { subject_set?: unknown }).subject_set)
    );
    assert.ok(subjects.length > 50, `Only ${subjects.length} tuples`);
    assert.deepStrictEqual(
        subjects.filter((subject) => /staff:|super_admin|platform/.test(subject)),
        []
    );
});

Then("the Owner's team list holds the Owner only", async function (this: BddWorldInterface) {
    const { tenantId, ownerId } = theScene();
    const response = await this.agent()
        .get('/api/v1/users')
        .set('Authorization', `Bearer ${makeActiveUserToken(tenantId, ownerId)}`);
    assert.strictEqual(response.status, 200, JSON.stringify(response.body));
    const body = response.body as { data?: { id: string }[] };
    assert.deepStrictEqual(
        (body.data ?? []).map(({ id }) => id),
        [ownerId]
    );
});

Then('no member row exists for either Super Admin', async function () {
    const identities = Object.values(theScene().staff);
    assert.strictEqual(await fixturesPrisma.user.count({ where: { kratosIdentityId: { in: identities } } }), 0);
});
