/**
 * US1.3.5 — Super Admins (E1 D17) and break-glass (v5.2 Architecture §2.1). A fresh tenant with an Owner and two fresh
 * staff identities per scenario; the staff hold only `platform:referralai#admin` in the stand-in Keto. Tenant, member,
 * audit rows and any open window are removed afterwards.
 */

import { After, DataTable, Given, Then, When } from '@cucumber/cucumber';
import assert from 'assert';
import * as jwt from 'jsonwebtoken';
import { ulid } from 'ulid';

import { membershipTuple, tenantGrantTuples } from '../../../../src/common/auth/authz/keto-tuples';
import { RoleEnum } from '../../../../src/common/enums/role.enum';
import { SERVICE_ACTOR } from '../../../../src/common/events/actor';
import { RedisService } from '../../../../src/common/redis/redis.service';
import { BreakGlassService } from '../../../../src/features/break-glass/break-glass.service';
import { getTestApp } from '../../support/app.bootstrap';
import { cleanupTenant, createActiveTenant, ensureMember, fixturesPrisma, purgeAuditRows } from '../../support/db.fixtures';
import { makeActiveUserToken, makeHydraUserToken, makePlatformConsoleHydraToken } from '../../support/jwt.helper';
import { ketoChecksFor, setKetoTuples } from '../../support/nock.setup';
import type { BddWorldInterface } from '../../support/world';

type Admin = 'first' | 'second';

interface Scene {
    tenantId: string;
    ownerId: string;
    staff: Record<Admin, string>;
    requestId: string | null;
}

let scene: Scene | null = null;

After({ tags: '@super-admin' }, async function () {
    if (scene) {
        for (const identity of Object.values(scene.staff)) {
            await getTestApp().get(RedisService).del(`${scene.tenantId}:break-glass:${identity}`, false);
        }
        await purgeAuditRows([scene.tenantId]);
        await fixturesPrisma.userRole.deleteMany({ where: { userId: scene.ownerId } });
        await fixturesPrisma.user.deleteMany({ where: { tenantId: scene.tenantId } });
        await cleanupTenant(scene.tenantId);
    }
    scene = null;
});

function theScene(): Scene {
    assert.ok(scene, 'No tenant and Super Admins in this scenario');
    return scene;
}

const platformToken = (admin: Admin): string => makePlatformConsoleHydraToken(theScene().staff[admin]);

/** The gateway's exchange of a platform-console token, as Traefik forwardAuth calls it. */
function exchange(world: BddWorldInterface, hydraToken: string, breakGlassTenant?: string) {
    const request = world
        .agent()
        .get('/internal/validate-token')
        .set('X-Gateway-Secret', process.env['GATEWAY_SHARED_SECRET']!)
        .set('Authorization', `Bearer ${hydraToken}`)
        .set('X-Forwarded-Method', 'GET')
        .set('X-Forwarded-Uri', '/api/v1/users');
    return breakGlassTenant ? request.set('X-Break-Glass-Tenant', breakGlassTenant) : request;
}

async function platformCall(world: BddWorldInterface, admin: Admin, method: 'post', url: string, body?: object) {
    const issued = await exchange(world, platformToken(admin));
    assert.strictEqual(issued.status, 200, `Platform sign-in failed: ${JSON.stringify(issued.body)}`);
    const token = (issued.body as { token: string }).token;
    return world.agent()[method](url).set('Authorization', `Bearer ${token}`).set('Idempotency-Key', `us135-${ulid()}`).send(body);
}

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
    scene = { tenantId, ownerId, staff, requestId: null };
});

When('the first Super Admin asks for break-glass access to the tenant without a reason', async function (this: BddWorldInterface) {
    this.response = await platformCall(this, 'first', 'post', '/api/v1/admin/break-glass', { tenant_id: theScene().tenantId });
});

When(/^the first Super Admin asks for break-glass access to the tenant because "([^"]+)"$/, async function (this: BddWorldInterface, reason: string) {
    this.response = await platformCall(this, 'first', 'post', '/api/v1/admin/break-glass', { tenant_id: theScene().tenantId, reason });
    const body = this.response.body as { request_id?: string; data?: { request_id?: string } };
    theScene().requestId = body.request_id ?? body.data?.request_id ?? null;
});

When(/^the (first|second) Super Admin approves (?:their own|the) request$/, async function (this: BddWorldInterface, admin: Admin) {
    assert.ok(theScene().requestId, 'No break-glass request in this scenario');
    this.response = await platformCall(this, admin, 'post', `/api/v1/admin/break-glass/${theScene().requestId}/approve`);
});

When("the first Super Admin reads the tenant's users through the window", async function (this: BddWorldInterface) {
    this.response = await exchange(this, platformToken('first'), theScene().tenantId);
    assert.strictEqual(this.response.status, 200, `Break-glass exchange failed: ${JSON.stringify(this.response.body)}`);
});

When("the window's expiry job runs", async function () {
    const { tenantId, staff } = theScene();
    const breakGlass = getTestApp().get(BreakGlassService);
    const grant = await breakGlass.activeGrant(staff.first, tenantId);
    assert.ok(grant, 'No open window to expire');
    await breakGlass.expire({ tenantId, grantId: grant.grantId, staffIdentityId: staff.first });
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

Then('the request is pending and opens nothing yet', async function (this: BddWorldInterface) {
    const body = this.response!.body as { status?: string; data?: { status?: string } };
    assert.strictEqual(body.status ?? body.data?.status, 'pending');
    const { tenantId } = theScene();
    const early = await exchange(this, platformToken('first'), tenantId);
    assert.strictEqual(early.status, 403, `The unapproved request already gave access: ${early.status}`);
});

Then("the window is the first Super Admin's and closes one hour after it opened", function (this: BddWorldInterface) {
    const raw = this.response!.body as Record<string, unknown> & { data?: Record<string, unknown> };
    const body = (raw.data ?? raw) as { requested_by: string; approved_by: string; opened_at: string; expires_at: string };
    const { staff } = theScene();
    assert.deepStrictEqual([body.requested_by, body.approved_by], [`super_admin:${staff.first}`, `super_admin:${staff.second}`]);
    assert.strictEqual(new Date(body.expires_at).getTime() - new Date(body.opened_at).getTime(), 60 * 60 * 1000);
});

Then('the gateway answers with a read-only break-glass token for the tenant, valid at most one minute', function (this: BddWorldInterface) {
    const claims = jwt.decode((this.response!.body as { token: string }).token) as {
        source: string;
        tenant_id: string;
        perms: string[];
        iat: number;
        exp: number;
    };
    assert.strictEqual(claims.source, 'break_glass');
    assert.strictEqual(claims.tenant_id, theScene().tenantId);
    assert.ok(
        claims.perms.length > 0 && claims.perms.every((permission) => permission.endsWith(':read')),
        `Not read-only: ${claims.perms.join(', ')}`
    );
    assert.ok(claims.exp - claims.iat <= 60, `Lifetime ${claims.exp - claims.iat}s`);
});

Then('the first Super Admin can no longer read the tenant', async function (this: BddWorldInterface) {
    const response = await exchange(this, platformToken('first'), theScene().tenantId);
    assert.strictEqual(response.status, 403);
});

Then(/^the tenant's audit log holds, with the reason "([^"]+)"$/, async function (reason: string, table: DataTable) {
    const { tenantId, staff } = theScene();
    const actorOf = (who: string): string => (who === 'system' ? SERVICE_ACTOR : `super_admin:${staff[who as Admin]}`);
    const rows = await fixturesPrisma.auditLog.findMany({ where: { tenantId }, orderBy: { occurredAt: 'asc' } });
    assert.deepStrictEqual(
        rows.map((row) => ({ action: row.action, actor: row.actor, reason: row.action === 'break_glass.expired' ? reason : row.reason })),
        table.hashes().map((row) => ({ action: row['action'], actor: actorOf(row['actor']!), reason }))
    );
});

Then('every Keto question about a Super Admin was asked in the platform namespace', function () {
    for (const identity of Object.values(theScene().staff)) {
        const asked = ketoChecksFor(`staff:${identity}`);
        assert.ok(asked.length > 0, 'No Keto question was asked about the Super Admin');
        assert.deepStrictEqual(
            [...new Set(asked.map(({ namespace, object, relation }) => `${namespace}:${object}#${relation}`))],
            ['platform:referralai#admin']
        );
    }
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
