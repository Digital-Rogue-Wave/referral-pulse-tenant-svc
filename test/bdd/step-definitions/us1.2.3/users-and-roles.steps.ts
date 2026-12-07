/**
 * US1.2.3 — users and roles: invite, list, /users/me, remove. The Owner is the seeded BDD Owner of the tenant; each
 * scenario's new user (row, role, invitation, audit rows) is removed afterwards.
 */

import { After, Before, Given, Then, When } from '@cucumber/cucumber';
import { EventEmitter2 } from '@nestjs/event-emitter';
import assert from 'assert';
import * as jwt from 'jsonwebtoken';
import type nock from 'nock';
import { ulid } from 'ulid';

import { ROLE_GRANTS } from '../../../../src/common/auth/authz/permission-catalog';
import { RoleEnum } from '../../../../src/common/enums/role.enum';
import { getTestApp } from '../../support/app.bootstrap';
import { clearInvitationsByEmails, ensureMember, fixturesPrisma, purgeAuditRowsByIds } from '../../support/db.fixtures';
import { BDD_OWNER, makeActiveUserToken, makeHydraUserToken, makeInviteeToken } from '../../support/jwt.helper';
import { denyKetoFor, expectKratosSessionRevocation, stubKratosIdentity } from '../../support/nock.setup';
import type { BddWorldInterface } from '../../support/world';

export interface NewUser {
    tenantId: string;
    email: string;
    kratosIdentityId: string;
    invitationId: string;
    token: string;
    userId?: string;
}

let actorToken = '';
let newUser: NewUser | null = null;
let sessionRevocation: nock.Scope | null = null;
let auditIds: string[] = [];
let extraUserIds: string[] = [];
let startedAt = new Date();

Before({ tags: '@users-and-roles' }, function () {
    startedAt = new Date();
});

After({ tags: '@users-and-roles' }, async function () {
    if (newUser) {
        const rows = await fixturesPrisma.user.findMany({ where: { tenantId: newUser.tenantId, email: newUser.email }, select: { id: true } });
        extraUserIds.push(...rows.map((r) => r.id));
        await clearInvitationsByEmails(newUser.tenantId, [newUser.email]);
    }
    await fixturesPrisma.userRole.deleteMany({ where: { userId: { in: extraUserIds } } });
    await fixturesPrisma.user.deleteMany({ where: { id: { in: extraUserIds } } });
    await purgeAuditRowsByIds(auditIds);
    newUser = null;
    sessionRevocation = null;
    auditIds = [];
    extraUserIds = [];
});

const ownerToken = (tenantId: string): string => makeActiveUserToken(tenantId);
const idempotent = (): string => `us123-${ulid()}`;

/** The user this scenario invited (shared with the US1.2.4 identity-event steps). */
export function theNewUser(): NewUser {
    assert.ok(newUser, 'No user was invited in this scenario');
    return newUser;
}

/** The raw token reaches only the invitation email; the in-process event that feeds the email carries it. */
function nextInvitationFor(email: string): Promise<{ invitationId: string; token: string }> {
    const events = getTestApp().get(EventEmitter2);
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`No invitation.created for ${email}`)), 5000);
        const listener = (event: { payload: { invitationId: string; email: string; token: string } }) => {
            if (event.payload.email === email) {
                clearTimeout(timer);
                events.off('invitation.created', listener);
                resolve({ invitationId: event.payload.invitationId, token: event.payload.token });
            }
        };
        events.on('invitation.created', listener);
    });
}

async function listedUser(world: BddWorldInterface, email: string) {
    const body = world.response!.body as { data: { id: string; email: string; status: string }[] };
    return body.data.find((u) => u.email === email);
}

// ─── Given ───────────────────────────────────────────────────────────────────

Given('a Campaign Manager of tenant {string} whose token claims users:manage, which Keto refuses', async function (tenantId: string) {
    const userId = ulid();
    await ensureMember({
        tenantId,
        userId,
        kratosIdentityId: `kratos-us123-${userId.toLowerCase()}`,
        email: `us123-op-${userId.toLowerCase()}@acme.com`,
        role: RoleEnum.OPERATOR
    });
    extraUserIds.push(userId);
    denyKetoFor(`user:${userId}`);
    actorToken = makeActiveUserToken(tenantId, userId, [...ROLE_GRANTS[RoleEnum.OPERATOR], 'users:manage']);
});

Given(
    /^the Owner of tenant "([^"]+)" has invited a new user as "(operator|viewer|support)"$/,
    async function (this: BddWorldInterface, tenantId: string, role: string) {
        const id = ulid().toLowerCase();
        const email = `us123-${id}@acme.com`;
        const invitation = nextInvitationFor(email);
        const response = await this.agent()
            .post('/api/v1/users/invite')
            .set('Authorization', `Bearer ${ownerToken(tenantId)}`)
            .set('Idempotency-Key', idempotent())
            .send({ email, role });
        assert.strictEqual(response.status, 201, JSON.stringify(response.body));
        newUser = { tenantId, email, kratosIdentityId: `kratos-us123-${id}`, ...(await invitation) };
    }
);

// ─── When ────────────────────────────────────────────────────────────────────

When(/^that member invites "([^"]+)" as "(operator|viewer|support)"$/, async function (this: BddWorldInterface, email: string, role: string) {
    this.response = await this.agent()
        .post('/api/v1/users/invite')
        .set('Authorization', `Bearer ${actorToken}`)
        .set('Idempotency-Key', idempotent())
        .send({ email, role });
});

When("that member removes the tenant's Owner", async function (this: BddWorldInterface) {
    this.response = await this.agent()
        .delete(`/api/v1/users/${BDD_OWNER.userId}`)
        .set('Authorization', `Bearer ${actorToken}`)
        .set('Idempotency-Key', idempotent());
});

When("that member lists the tenant's users", async function (this: BddWorldInterface) {
    this.response = await this.agent().get('/api/v1/users').set('Authorization', `Bearer ${actorToken}`);
});

When(/^the Owner of tenant "([^"]+)" lists the tenant's users$/, async function (this: BddWorldInterface, tenantId: string) {
    this.response = await this.agent()
        .get('/api/v1/users?limit=100')
        .set('Authorization', `Bearer ${ownerToken(tenantId)}`);
});

When(/^the Owner of tenant "([^"]+)" reads \/users\/me$/, async function (this: BddWorldInterface, tenantId: string) {
    this.response = await this.agent()
        .get('/api/v1/users/me')
        .set('Authorization', `Bearer ${ownerToken(tenantId)}`);
});

When(/^an invitee with no tenant reads \/users\/me$/, async function (this: BddWorldInterface) {
    this.response = await this.agent()
        .get('/api/v1/users/me')
        .set('Authorization', `Bearer ${makeInviteeToken('us123-invitee@acme.com')}`);
});

When('the new user signs in through Kratos and accepts the invitation', async function (this: BddWorldInterface) {
    const user = theNewUser();
    stubKratosIdentity(user.kratosIdentityId, user.email);
    const response = await this.agent()
        .post(`/api/v1/invitations/public/${user.token}/accept`)
        .set('Authorization', `Bearer ${makeInviteeToken(user.email, user.kratosIdentityId)}`)
        .set('Idempotency-Key', idempotent());
    assert.strictEqual(response.status, 200, JSON.stringify(response.body));
    user.userId = (response.body as { id: string }).id;
});

When('the Owner removes the new user', async function (this: BddWorldInterface) {
    const user = theNewUser();
    assert.ok(user.userId, 'The new user has not joined');
    sessionRevocation = expectKratosSessionRevocation(user.kratosIdentityId);
    this.response = await this.agent()
        .delete(`/api/v1/users/${user.userId}`)
        .set('Authorization', `Bearer ${ownerToken(user.tenantId)}`)
        .set('Idempotency-Key', idempotent());
});

// ─── Then ────────────────────────────────────────────────────────────────────

Then(/^\/users\/me answers the Owner's id, email, role "owner", perms and the tenant$/, async function (this: BddWorldInterface) {
    assert.strictEqual(this.response!.status, 200, JSON.stringify(this.response!.body));
    const me = this.response!.body as Record<string, unknown>;
    const tenant = await fixturesPrisma.tenant.findUniqueOrThrow({ where: { id: 'default-tenant' }, select: { id: true, name: true, slug: true } });
    assert.deepStrictEqual(
        { id: me['id'], email: me['email'], role: me['role'], tenant: me['tenant'] },
        { id: BDD_OWNER.userId, email: BDD_OWNER.email, role: 'owner', tenant }
    );
    assert.ok(Array.isArray(me['perms']) && (me['perms'] as string[]).includes('users:manage'), 'perms is not the snapshot');
});

Then(/^\/users\/me answers the invitee's email, with no id, role, perms or tenant$/, function (this: BddWorldInterface) {
    assert.strictEqual(this.response!.status, 200, JSON.stringify(this.response!.body));
    const me = this.response!.body as Record<string, unknown>;
    assert.deepStrictEqual(
        { id: me['id'], email: me['email'], role: me['role'], perms: me['perms'], tenant: me['tenant'] },
        { id: null, email: 'us123-invitee@acme.com', role: null, perms: [], tenant: null }
    );
});

Then(/^the new user is listed with status "(invited|active)"$/, async function (this: BddWorldInterface, status: string) {
    assert.strictEqual(this.response!.status, 200, JSON.stringify(this.response!.body));
    const listed = await listedUser(this, theNewUser().email);
    assert.ok(listed, 'The new user is not in the list');
    assert.strictEqual(listed.status, status);
});

Then("the new user's Ory sessions were revoked", function () {
    assert.ok(sessionRevocation?.isDone(), 'Kratos was not asked to end the sessions');
});

Then('user.disabled is queued for the new user', async function () {
    const user = theNewUser();
    // Published events are written to event_outbox in the disable's own transaction (the relay publishes them).
    const rows = await fixturesPrisma.eventOutbox.findMany({
        where: { tenantId: user.tenantId, eventType: 'user.disabled', aggregateId: user.userId! }
    });
    assert.strictEqual(rows.length, 1, `Expected one user.disabled outbox row, found ${rows.length}`);
});

Then("the new user's next token exchange carries no tenant and no perms", async function (this: BddWorldInterface) {
    const user = theNewUser();
    const response = await this.agent()
        .get('/internal/validate-token')
        .set('X-Gateway-Secret', process.env['GATEWAY_SHARED_SECRET']!)
        .set('Authorization', `Bearer ${makeHydraUserToken(user.kratosIdentityId)}`);
    assert.strictEqual(response.status, 200, JSON.stringify(response.body));
    const claims = jwt.decode((response.body as { token: string }).token) as Record<string, unknown>;
    assert.deepStrictEqual(
        { tenant_id: claims['tenant_id'], user_id: claims['user_id'], perms: claims['perms'] },
        { tenant_id: null, user_id: null, perms: [] }
    );
});

Then(
    /^the audit log holds "(user\.invited|user\.disabled)"( of the new user)? by the Owner$/,
    async function (action: string, ofTheNewUser?: string) {
        const user = theNewUser();
        const rows = await fixturesPrisma.auditLog.findMany({
            where: {
                tenantId: user.tenantId,
                action,
                actor: `user:${BDD_OWNER.userId}`,
                occurredAt: { gte: startedAt },
                ...(ofTheNewUser ? { targetId: user.userId } : { targetId: user.invitationId })
            }
        });
        auditIds.push(...rows.map((r) => r.id));
        assert.strictEqual(rows.length, 1, `Expected one ${action} audit row, found ${rows.length}`);
    }
);
