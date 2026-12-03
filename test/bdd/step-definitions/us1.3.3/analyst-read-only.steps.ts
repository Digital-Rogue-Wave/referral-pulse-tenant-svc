/**
 * US1.3.3 — the Analyst (Keto role viewer) is strictly read-only. Each scenario creates a tenant with an Owner and an
 * Analyst; the Analyst signs in through the real exchange with the viewer role's tuples in the stand-in Keto.
 */

import { After, DataTable, Given, Then, When } from '@cucumber/cucumber';
import assert from 'assert';
import * as jwt from 'jsonwebtoken';
import { ulid } from 'ulid';

import { ROLE_GRANTS } from '../../../../src/common/auth/authz/permission-catalog';
import { RoleEnum } from '../../../../src/common/enums/role.enum';
import { IS_PUBLIC_KEY } from '../../../../src/types/app.type';
import { cleanupTenant, createActiveTenant, ensureMember, fixturesPrisma } from '../../support/db.fixtures';
import { makeActiveUserToken, makeHydraUserToken } from '../../support/jwt.helper';
import { setKetoTuples } from '../../support/nock.setup';
import { declares, registeredRoutes } from '../../support/routes';
import type { BddWorldInterface } from '../../support/world';

interface AnalystTenant {
    tenantId: string;
    ownerId: string;
    analystId: string;
    analystToken: string;
}

let tenant: AnalystTenant | null = null;
/** Every call the Analyst made in the "every mutating route" step, with its status. */
let calls: { route: string; status: number }[] = [];

After({ tags: '@analyst-read-only' }, async function () {
    if (tenant) {
        await fixturesPrisma.userRole.deleteMany({ where: { userId: { in: [tenant.ownerId, tenant.analystId] } } });
        await fixturesPrisma.invitation.deleteMany({ where: { tenantId: tenant.tenantId } });
        await fixturesPrisma.user.deleteMany({ where: { tenantId: tenant.tenantId } });
        await cleanupTenant(tenant.tenantId);
    }
    tenant = null;
    calls = [];
});

function theTenant(): AnalystTenant {
    assert.ok(tenant, 'No Analyst signed in in this scenario');
    return tenant;
}

const isRefusal = (error: unknown): boolean => /violates check constraint|23514/.test(String((error as Error)?.message ?? error));

// ─── Given / When ────────────────────────────────────────────────────────────

Given("an Analyst of a fresh tenant has signed in, Keto holding the viewer role's tuples for them", async function (this: BddWorldInterface) {
    const tenantId = ulid();
    const ownerId = ulid();
    const analystId = ulid();
    await createActiveTenant(tenantId);
    for (const [userId, role] of [
        [ownerId, RoleEnum.OWNER],
        [analystId, RoleEnum.VIEWER]
    ] as const) {
        const id = userId.toLowerCase();
        await ensureMember({ tenantId, userId, kratosIdentityId: `kratos-us133-${id}`, email: `us133-${id}@acme.com`, role });
    }
    setKetoTuples(`user:${analystId}`, tenantId, ROLE_GRANTS[RoleEnum.VIEWER]);

    const response = await this.agent()
        .get('/internal/validate-token')
        .set('X-Gateway-Secret', process.env['GATEWAY_SHARED_SECRET']!)
        .set('Authorization', `Bearer ${makeHydraUserToken(`kratos-us133-${analystId.toLowerCase()}`)}`);
    assert.strictEqual(response.status, 200, `Exchange failed: ${JSON.stringify(response.body)}`);
    const body = response.body as { token?: string; data?: { token?: string } };
    const analystToken = body.token ?? body.data?.token;
    assert.ok(analystToken, 'No internal JWT in the exchange response');
    tenant = { tenantId, ownerId, analystId, analystToken };
});

When(
    'the Analyst calls every POST, PUT, PATCH and DELETE route of tenant-service, except public routes and these routes on their own record',
    async function (this: BddWorldInterface, table: DataTable) {
        const ownRecord = new Set(table.hashes().map((row) => `${row['method']} ${row['path']}`));
        const routes = registeredRoutes().filter((route) => route.method !== 'GET' && !declares(route, IS_PUBLIC_KEY) && !ownRecord.has(route.route));
        assert.ok(routes.length > 40, `Only ${routes.length} mutating routes found`);
        const { analystToken } = theTenant();
        for (const route of routes) {
            const url = route.url.replace(/:[A-Za-z]+/g, () => ulid());
            const response = await this.agent()
                [route.method.toLowerCase() as 'post' | 'put' | 'patch' | 'delete'](url)
                .set('Authorization', `Bearer ${analystToken}`)
                .set('Idempotency-Key', `us133-${ulid()}`)
                .send({});
            calls.push({ route: route.route, status: response.status });
        }
    }
);

When('the Analyst reads their own profile', async function (this: BddWorldInterface) {
    this.response = await this.agent().get('/api/v1/users/me').set('Authorization', `Bearer ${theTenant().analystToken}`);
});

When("the Analyst lists the tenant's Connections", async function (this: BddWorldInterface) {
    this.response = await this.agent().get('/api/v1/connections').set('Authorization', `Bearer ${theTenant().analystToken}`);
});

When("the Analyst's Owner sets the Analyst's role to {string}", async function (this: BddWorldInterface, role: string) {
    const { tenantId, ownerId, analystId } = theTenant();
    this.response = await this.agent()
        .put(`/api/v1/users/${analystId}/roles`)
        .set('Authorization', `Bearer ${makeActiveUserToken(tenantId, ownerId)}`)
        .set('Idempotency-Key', `us133-${ulid()}`)
        .send({ role });
});

When('the Owner invites {string} as {string}', async function (this: BddWorldInterface, email: string, role: string) {
    const { tenantId, ownerId } = theTenant();
    this.response = await this.agent()
        .post('/api/v1/invitations')
        .set('Authorization', `Bearer ${makeActiveUserToken(tenantId, ownerId)}`)
        .set('Idempotency-Key', `us133-${ulid()}`)
        .send({ email, role });
});

// ─── Then ────────────────────────────────────────────────────────────────────

Then('every one of those calls is refused with 403', function () {
    const allowed = calls.filter(({ status }) => status !== 403).map(({ route, status }) => `${route} → ${status}`);
    assert.deepStrictEqual(allowed, [], `Not refused:\n${allowed.join('\n')}`);
});

Then("the Analyst's internal JWT carries exactly these permissions", function (table: DataTable) {
    const perms = (jwt.decode(theTenant().analystToken) as { perms?: string[] }).perms ?? [];
    assert.deepStrictEqual(
        [...perms].sort(),
        table
            .hashes()
            .map((row) => row['permission'])
            .sort()
    );
});

Then('the profile says the role is {string}', function (this: BddWorldInterface, role: string) {
    const body = this.response!.body as { role?: string; data?: { role?: string } };
    assert.strictEqual(body.role ?? body.data?.role, role);
});

Then("the Analyst's stored role is still {string}", async function (role: string) {
    const user = await fixturesPrisma.user.findUniqueOrThrow({ where: { id: theTenant().analystId }, select: { role: true } });
    assert.strictEqual(user.role, role);
});

Then("the database refuses a role named {string}, and refuses it as a member's role", async function (role: string) {
    const roleInsert = await fixturesPrisma.role.create({ data: { name: role } }).then(
        () => 'accepted',
        (error: unknown) => (isRefusal(error) ? 'refused' : String(error))
    );
    const memberUpdate = await fixturesPrisma.user.update({ where: { id: theTenant().analystId }, data: { role } }).then(
        () => 'accepted',
        (error: unknown) => (isRefusal(error) ? 'refused' : String(error))
    );
    assert.deepStrictEqual({ roleInsert, memberUpdate }, { roleInsert: 'refused', memberUpdate: 'refused' });
});

Then('exactly the roles owner, operator, support and viewer exist', async function () {
    const roles = await fixturesPrisma.role.findMany({ select: { name: true }, orderBy: { name: 'asc' } });
    assert.deepStrictEqual(
        roles.map(({ name }) => name),
        ['operator', 'owner', 'support', 'viewer']
    );
    assert.deepStrictEqual(Object.values(RoleEnum).sort(), ['operator', 'owner', 'support', 'viewer']);
});
