/**
 * US1.3.8 — the Campaign Manager's grants. A fresh tenant with one Campaign Manager, signed in through the real exchange
 * with the operator role's tuples in the stand-in Keto. Tenant and member are deleted afterwards.
 */

import { After, DataTable, Given, Then, When } from '@cucumber/cucumber';
import assert from 'assert';
import * as jwt from 'jsonwebtoken';
import { ulid } from 'ulid';

import { AuthorizationService } from '../../../../src/common/auth/authz/authorization.service';
import { LIVE_CHECK_PERMISSIONS, ROLE_GRANTS, type Permission } from '../../../../src/common/auth/authz/permission-catalog';
import { PERMISSIONS_KEY } from '../../../../src/common/auth/require-permission.decorator';
import { RoleEnum } from '../../../../src/common/enums/role.enum';
import { getTestApp } from '../../support/app.bootstrap';
import { cleanupTenant, createActiveTenant, ensureMember, fixturesPrisma } from '../../support/db.fixtures';
import { makeHydraUserToken } from '../../support/jwt.helper';
import { ketoChecksFor, setKetoTuples } from '../../support/nock.setup';
import { registeredRoutes } from '../../support/routes';
import type { BddWorldInterface } from '../../support/world';

interface CampaignManager {
    tenantId: string;
    userId: string;
    token: string;
}

let manager: CampaignManager | null = null;
let calls: { route: string; status: number }[] = [];

After({ tags: '@campaign-manager' }, async function () {
    if (manager) {
        await fixturesPrisma.userRole.deleteMany({ where: { userId: manager.userId } });
        await fixturesPrisma.user.deleteMany({ where: { tenantId: manager.tenantId } });
        await cleanupTenant(manager.tenantId);
    }
    manager = null;
    calls = [];
});

function theManager(): CampaignManager {
    assert.ok(manager, 'No Campaign Manager signed in in this scenario');
    return manager;
}

const perms = (): string[] => (jwt.decode(theManager().token) as { perms?: string[] }).perms ?? [];
const authorization = (): AuthorizationService => getTestApp().get(AuthorizationService);

// ─── Given / When ────────────────────────────────────────────────────────────

Given(
    "a Campaign Manager of a fresh tenant has signed in, Keto holding the operator role's tuples for them",
    async function (this: BddWorldInterface) {
        const tenantId = ulid();
        const userId = ulid();
        const kratosIdentityId = `kratos-us138-${userId.toLowerCase()}`;
        await createActiveTenant(tenantId);
        await ensureMember({ tenantId, userId, kratosIdentityId, email: `us138-${userId.toLowerCase()}@acme.com`, role: RoleEnum.OPERATOR });
        setKetoTuples(`user:${userId}`, tenantId, ROLE_GRANTS[RoleEnum.OPERATOR]);

        const response = await this.agent()
            .get('/internal/validate-token')
            .set('X-Gateway-Secret', process.env['GATEWAY_SHARED_SECRET']!)
            .set('Authorization', `Bearer ${makeHydraUserToken(kratosIdentityId)}`);
        assert.strictEqual(response.status, 200, `Exchange failed: ${JSON.stringify(response.body)}`);
        const body = response.body as { token?: string; data?: { token?: string } };
        const token = body.token ?? body.data?.token;
        assert.ok(token, 'No internal JWT in the exchange response');
        manager = { tenantId, userId, token };
    }
);

When(
    'the Campaign Manager calls every tenant-service route that requires api_keys:manage, users or tenant',
    async function (this: BddWorldInterface) {
        const ownerOnly = (permission: string): boolean => permission === 'api_keys:manage' || /^(users|tenant):/.test(permission);
        const routes = registeredRoutes().filter((route) =>
            ((Reflect.getMetadata(PERMISSIONS_KEY, route.handler) as string[] | undefined) ?? []).some(ownerOnly)
        );
        assert.ok(routes.length > 30, `Only ${routes.length} Owner-only routes found`);
        for (const route of routes) {
            const url = route.url.replace(/:[A-Za-z]+/g, () => ulid());
            const response = await this.agent()
                [route.method.toLowerCase() as 'get' | 'post' | 'put' | 'patch' | 'delete'](url)
                .set('Authorization', `Bearer ${theManager().token}`)
                .set('Idempotency-Key', `us138-${ulid()}`)
                .send({});
            calls.push({ route: route.route, status: response.status });
        }
    }
);

// ─── Then ────────────────────────────────────────────────────────────────────

Then("the Campaign Manager's internal JWT carries exactly these permissions", function (table: DataTable) {
    assert.deepStrictEqual(
        [...perms()].sort(),
        table
            .hashes()
            .map((row) => row['permission'])
            .sort()
    );
});

Then('Keto, asked live, allows the Campaign Manager payouts:write, payouts:cancel and participants:ban', async function () {
    const { tenantId, userId } = theManager();
    const money: Permission[] = ['payouts:write', 'payouts:cancel', 'participants:ban'];
    // The exchange asked Keto for every relation while it built the JWT; only the checks after it count here.
    const before = ketoChecksFor(`user:${userId}`).length;
    for (const permission of money) {
        assert.ok(LIVE_CHECK_PERMISSIONS.has(permission), `${permission} is not checked live`);
        assert.strictEqual(await authorization().userHas(userId, tenantId, permission), true, `Keto refuses ${permission}`);
    }
    const asked = ketoChecksFor(`user:${userId}`)
        .slice(before)
        .map(({ namespace, relation }) => `${namespace}:${relation}`);
    assert.deepStrictEqual([...asked].sort(), [...money].sort());
});

Then('the Campaign Manager is refused each of these, in the JWT and live in Keto', async function (table: DataTable) {
    const { tenantId, userId } = theManager();
    for (const { permission } of table.hashes() as { permission: Permission }[]) {
        assert.ok(!perms().includes(permission), `The JWT carries ${permission}`);
        assert.strictEqual(await authorization().userHas(userId, tenantId, permission), false, `Keto allows ${permission}`);
    }
});

Then("every one of the Campaign Manager's calls is refused with 403", function () {
    const allowed = calls.filter(({ status }) => status !== 403).map(({ route, status }) => `${route} → ${status}`);
    assert.deepStrictEqual(allowed, [], `Not refused:\n${allowed.join('\n')}`);
});

Then('the Campaign Manager holds campaigns:write in the JWT, a snapshot permission no live check overrides', async function () {
    const { tenantId, userId } = theManager();
    assert.ok(perms().includes('campaigns:write'), 'The JWT does not carry campaigns:write');
    assert.ok(!LIVE_CHECK_PERMISSIONS.has('campaigns:write'), 'campaigns:write is checked live');
    assert.strictEqual(await authorization().userHas(userId, tenantId, 'campaigns:write'), true);
});
