/**
 * US1.2.4 — identity events and the session index. Event scenarios reuse the US1.2.3 new user (invited, joined,
 * removed); session scenarios sign in a fresh Campaign Manager, removed afterwards with their sessions (cascade).
 */

import { After, Given, Then, When } from '@cucumber/cucumber';
import assert from 'assert';
import { createHash } from 'crypto';
import * as jwt from 'jsonwebtoken';
import { ulid } from 'ulid';

import { RoleEnum } from '../../../../src/common/enums/role.enum';
import { RedisService } from '../../../../src/common/redis/redis.service';
import { getTestApp } from '../../support/app.bootstrap';
import { ensureMember, fixturesPrisma } from '../../support/db.fixtures';
import { makeActiveUserToken, makeHydraUserToken } from '../../support/jwt.helper';
import { expectKratosSessionRevocation, stubKratosIdentity } from '../../support/nock.setup';
import type { BddWorldInterface } from '../../support/world';
import { theNewUser } from '../us1.2.3/users-and-roles.steps';

const USER_EVENTS = ['user.registered', 'user.role_changed', 'user.logged_in', 'user.disabled'] as const;

interface SignedIn {
    tenantId: string;
    userId: string;
    kratosIdentityId: string;
    hydraToken: string;
    tokenHash: string;
}

let member: SignedIn | null = null;
let lastToken: string | null = null;
/** Redis methods replaced while "Redis is unavailable", restored after the scenario. */
let restoreRedis: (() => void) | null = null;

After({ tags: '@identity-events' }, async function () {
    restoreRedis?.();
    restoreRedis = null;
    if (member) {
        await fixturesPrisma.userRole.deleteMany({ where: { userId: member.userId } });
        await fixturesPrisma.user.deleteMany({ where: { id: member.userId } });
    }
    member = null;
    lastToken = null;
});

function theMember(): SignedIn {
    assert.ok(member, 'No Campaign Manager signed in in this scenario');
    return member;
}

const redis = (): RedisService => getTestApp().get(RedisService);
const mirrorOf = (session: SignedIn) => redis().get(`${session.tenantId}:session:${session.tokenHash}`, { tenantScoped: false });

function exchange(world: BddWorldInterface, hydraToken: string) {
    return world
        .agent()
        .get('/internal/validate-token')
        .set('X-Gateway-Secret', process.env['GATEWAY_SHARED_SECRET']!)
        .set('Authorization', `Bearer ${hydraToken}`);
}

async function userEvents() {
    const user = theNewUser();
    const rows = await fixturesPrisma.eventOutbox.findMany({
        where: { tenantId: user.tenantId, eventType: { in: [...USER_EVENTS] }, aggregateId: user.userId! }
    });
    return rows.map((row) => ({ type: row.eventType, properties: (row.payload as { properties: Record<string, unknown> }).properties }));
}

// ─── Given / When ────────────────────────────────────────────────────────────

When(/^the Owner changes the new user's role to "(operator|viewer|support)"$/, async function (this: BddWorldInterface, role: string) {
    const user = theNewUser();
    const response = await this.agent()
        .put(`/api/v1/users/${user.userId}/roles`)
        .set('Authorization', `Bearer ${makeActiveUserToken(user.tenantId)}`)
        .set('Idempotency-Key', `us124-${ulid()}`)
        .send({ role });
    assert.strictEqual(response.status, 200, JSON.stringify(response.body));
});

When('Ory reports that the new user signed in', async function (this: BddWorldInterface) {
    const response = await this.agent()
        .post('/api/v1/webhook/ory/login')
        .set('x-ory-api-key', process.env['ORY_WEBHOOK_API_KEY']!)
        .send({ identity: { id: theNewUser().kratosIdentityId }, authentication_method: 'password' });
    assert.ok([200, 201].includes(response.status), `${response.status} ${JSON.stringify(response.body)}`);
});

Given(
    /^a Campaign Manager of tenant "([^"]+)" has signed in and exchanged their Hydra token$/,
    async function (this: BddWorldInterface, tenantId: string) {
        const userId = ulid();
        const kratosIdentityId = `kratos-us124-${userId.toLowerCase()}`;
        await ensureMember({ tenantId, userId, kratosIdentityId, email: `us124-${userId.toLowerCase()}@acme.com`, role: RoleEnum.OPERATOR });
        stubKratosIdentity(kratosIdentityId, `us124-${userId.toLowerCase()}@acme.com`);
        const hydraToken = makeHydraUserToken(kratosIdentityId);
        member = { tenantId, userId, kratosIdentityId, hydraToken, tokenHash: createHash('sha256').update(hydraToken).digest('hex') };
        const response = await exchange(this, hydraToken);
        assert.strictEqual(response.status, 200, JSON.stringify(response.body));
    }
);

Given('Redis is unavailable', function () {
    const client = redis() as unknown as Record<string, unknown>;
    const methods = ['get', 'set', 'del', 'addToSet', 'takeSet', 'setNx'] as const;
    const originals = Object.fromEntries(methods.map((name) => [name, client[name]]));
    for (const name of methods) {
        client[name] = () => Promise.reject(new Error('Redis unavailable (BDD)'));
    }
    restoreRedis = () => methods.forEach((name) => (client[name] = originals[name]));
});

When(/^the Owner of tenant "([^"]+)" removes that Campaign Manager$/, async function (this: BddWorldInterface, tenantId: string) {
    const signedIn = theMember();
    expectKratosSessionRevocation(signedIn.kratosIdentityId);
    const response = await this.agent()
        .delete(`/api/v1/users/${signedIn.userId}`)
        .set('Authorization', `Bearer ${makeActiveUserToken(tenantId)}`)
        .set('Idempotency-Key', `us124-${ulid()}`);
    assert.strictEqual(response.status, 204, JSON.stringify(response.body));
});

When('the gateway exchanges the same Hydra token again', async function (this: BddWorldInterface) {
    this.response = await exchange(this, theMember().hydraToken);
    lastToken = (this.response.body as { token?: string }).token ?? null;
});

// ─── Then ────────────────────────────────────────────────────────────────────

Then('the outbox holds user.registered, user.role_changed, user.logged_in and user.disabled for the new user', async function () {
    const types = (await userEvents()).map((e) => e.type).sort();
    assert.deepStrictEqual(types, [...USER_EVENTS].sort());
});

Then('each of them carries the tenant, the new user, a role and an actor', async function () {
    const user = theNewUser();
    for (const event of await userEvents()) {
        const p = event.properties;
        assert.strictEqual(p['tenant_id'], user.tenantId, `${event.type} tenant_id`);
        assert.strictEqual(p['user_id'], user.userId, `${event.type} user_id`);
        assert.ok(['owner', 'operator', 'viewer', 'support'].includes(String(p['role'])), `${event.type} role ${String(p['role'])}`);
        assert.match(String(p['actor']), /^(user|service|super_admin):/, `${event.type} actor`);
        assert.ok('previous_role' in p, `${event.type} previous_role`);
    }
});

Then(/^user\.role_changed carries role "([a-z]+)" and previous_role "([a-z]+)"$/, async function (role: string, previous: string) {
    const changed = (await userEvents()).find((e) => e.type === 'user.role_changed');
    assert.ok(changed, 'No user.role_changed');
    assert.deepStrictEqual([changed.properties['role'], changed.properties['previous_role']], [role, previous]);
});

Then('none of them carries an email, a token, a password or a secret', async function () {
    const user = theNewUser();
    for (const event of await userEvents()) {
        const wire = JSON.stringify(event.properties);
        assert.ok(!/email|token|password|secret|credential/i.test(Object.keys(event.properties).join(',')), `${event.type} names a credential field`);
        assert.ok(!wire.includes(user.email) && !wire.includes(user.token), `${event.type} carries the email or the invitation token`);
    }
});

Then("the session is recorded with the token's hash and mirrored to Redis under that hash", async function () {
    const signedIn = theMember();
    const row = await fixturesPrisma.session.findUnique({ where: { tokenHash: signedIn.tokenHash } });
    assert.ok(row, 'No session row for the token hash');
    assert.deepStrictEqual(
        { userId: row.userId, tenantId: row.tenantId, revokedAt: row.revokedAt },
        { userId: signedIn.userId, tenantId: signedIn.tenantId, revokedAt: null }
    );
    const mirror = (await mirrorOf(signedIn)) as { user_id?: string; roles?: string[] } | undefined;
    assert.deepStrictEqual({ user_id: mirror?.user_id, roles: mirror?.roles }, { user_id: signedIn.userId, roles: ['operator'] });
});

Then('the session is revoked in the table and gone from Redis', async function () {
    const signedIn = theMember();
    const row = await fixturesPrisma.session.findUniqueOrThrow({ where: { tokenHash: signedIn.tokenHash } });
    assert.ok(row.revokedAt, 'The session is not revoked');
    assert.strictEqual(await mirrorOf(signedIn), undefined);
});

Then("the internal JWT still carries the Campaign Manager's tenant and permissions", function () {
    assert.ok(lastToken, 'No internal JWT');
    const claims = jwt.decode(lastToken) as Record<string, unknown>;
    const signedIn = theMember();
    assert.strictEqual(claims['tenant_id'], signedIn.tenantId);
    assert.strictEqual(claims['user_id'], signedIn.userId);
    assert.ok(Array.isArray(claims['perms']) && (claims['perms'] as string[]).length > 0, 'No permissions');
});
