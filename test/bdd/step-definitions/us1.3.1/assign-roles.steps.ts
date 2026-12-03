/**
 * US1.3.1 — PUT /v1/users/{id}/roles. Each scenario creates its own tenant with an Owner, a Campaign Manager and an
 * Analyst (members written directly), and deletes it afterwards.
 */

import { After, Given, Then, When } from '@cucumber/cucumber';
import assert from 'assert';
import { ulid } from 'ulid';

import { ROLE_GRANTS } from '../../../../src/common/auth/authz/permission-catalog';
import { RoleEnum } from '../../../../src/common/enums/role.enum';
import { cleanupTenant, createActiveTenant, ensureMember, fixturesPrisma } from '../../support/db.fixtures';
import { makeActiveUserToken } from '../../support/jwt.helper';
import { denyKetoFor } from '../../support/nock.setup';
import type { BddWorldInterface } from '../../support/world';

type Who = 'Owner' | 'Campaign Manager' | 'Analyst';

interface RolesTenant {
    tenantId: string;
    members: Record<Who, string>;
}

let tenant: RolesTenant | null = null;

After({ tags: '@assign-roles' }, async function () {
    if (tenant) {
        const ids = Object.values(tenant.members);
        await fixturesPrisma.userRole.deleteMany({ where: { userId: { in: ids } } });
        await fixturesPrisma.user.deleteMany({ where: { tenantId: tenant.tenantId } });
        await cleanupTenant(tenant.tenantId);
    }
    tenant = null;
});

function theTenant(): RolesTenant {
    assert.ok(tenant, 'No tenant in this scenario');
    return tenant;
}

async function roleOf(who: Who): Promise<string> {
    const user = await fixturesPrisma.user.findUniqueOrThrow({ where: { id: theTenant().members[who] }, select: { role: true } });
    return user.role;
}

function setRole(world: BddWorldInterface, token: string, target: Who, role: string) {
    return world
        .agent()
        .put(`/api/v1/users/${theTenant().members[target]}/roles`)
        .set('Authorization', `Bearer ${token}`)
        .set('Idempotency-Key', `us131-${ulid()}`)
        .send({ role });
}

const ownerToken = (): string => makeActiveUserToken(theTenant().tenantId, theTenant().members.Owner);

// ─── Given / When ────────────────────────────────────────────────────────────

Given('a tenant with an Owner, a Campaign Manager and an Analyst', async function () {
    const tenantId = ulid();
    await createActiveTenant(tenantId);
    const members = { Owner: ulid(), 'Campaign Manager': ulid(), Analyst: ulid() } as Record<Who, string>;
    const roles: Record<Who, RoleEnum> = { Owner: RoleEnum.OWNER, 'Campaign Manager': RoleEnum.OPERATOR, Analyst: RoleEnum.VIEWER };
    for (const who of Object.keys(members) as Who[]) {
        const id = members[who].toLowerCase();
        await ensureMember({
            tenantId,
            userId: members[who],
            kratosIdentityId: `kratos-us131-${id}`,
            email: `us131-${id}@acme.com`,
            role: roles[who]
        });
    }
    tenant = { tenantId, members };
});

When(
    /^the Campaign Manager, whose token claims users:manage but Keto refuses, sets the Analyst's role to "([a-z]+)"$/,
    async function (this: BddWorldInterface, role: string) {
        const managerId = theTenant().members['Campaign Manager'];
        denyKetoFor(`user:${managerId}`);
        const token = makeActiveUserToken(theTenant().tenantId, managerId, [...ROLE_GRANTS[RoleEnum.OPERATOR], 'users:manage']);
        this.response = await setRole(this, token, 'Analyst', role);
    }
);

When(/^the Owner sets the (Analyst|Campaign Manager)'s role to "([a-z]+)"$/, async function (this: BddWorldInterface, target: Who, role: string) {
    this.response = await setRole(this, ownerToken(), target, role);
});

When(/^the Owner sets their own role to "([a-z]+)"$/, async function (this: BddWorldInterface, role: string) {
    this.response = await setRole(this, ownerToken(), 'Owner', role);
});

// ─── Then ────────────────────────────────────────────────────────────────────

Then(/^the (Owner|Analyst)'s role is (?:still|now) "([a-z]+)"$/, async function (who: Who, role: string) {
    assert.strictEqual(await roleOf(who), role);
});

Then(/^the Keto membership of the Analyst is queued as "([a-z]+)"$/, async function (role: string) {
    const { tenantId, members } = theTenant();
    // The Keto sync listener queues the effect after the commit, asynchronously: at most 5 s.
    for (let attempt = 0; attempt < 50; attempt += 1) {
        const rows = await fixturesPrisma.sideEffectOutbox.findMany({ where: { tenantId, effectType: 'keto' } });
        const queued = rows.some((row) => {
            const payload = row.payload as { operation?: string; userId?: string; role?: string };
            return payload.operation === 'assign_role' && payload.userId === members.Analyst && payload.role === role;
        });
        if (queued) {
            return;
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.fail(`No Keto assign_role effect for the Analyst as ${role}`);
});

Then(
    /^user\.role_changed is queued for the Analyst with role "([a-z]+)" and previous_role "([a-z]+)"$/,
    async function (role: string, previous: string) {
        const { tenantId, members } = theTenant();
        const rows = await fixturesPrisma.eventOutbox.findMany({ where: { tenantId, eventType: 'user.role_changed', aggregateId: members.Analyst } });
        assert.strictEqual(rows.length, 1, `Expected one user.role_changed, found ${rows.length}`);
        const properties = (rows[0]!.payload as { properties: Record<string, unknown> }).properties;
        assert.deepStrictEqual([properties['role'], properties['previous_role']], [role, previous]);
    }
);
