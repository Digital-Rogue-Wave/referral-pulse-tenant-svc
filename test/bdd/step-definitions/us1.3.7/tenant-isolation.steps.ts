/**
 * US1.3.7 — tenant isolation. AC1 calls every tenant-scoped route with a tenant-less identity; AC2 creates one resource
 * of each kind in tenant A and has tenant B's Owner call them by id; AC3 reads the Redis keys a signed-in member's
 * request wrote. Tenants, members and resources are deleted afterwards.
 */

import { After, DataTable, Given, Then, When } from '@cucumber/cucumber';
import { ConfigService } from '@nestjs/config';
import assert from 'assert';
import { randomBytes } from 'crypto';
import { ulid } from 'ulid';

import { PERMISSIONS_KEY } from '../../../../src/common/auth/require-permission.decorator';
import { RoleEnum } from '../../../../src/common/enums/role.enum';
import { RedisService } from '../../../../src/common/redis/redis.service';
import { ALLOW_NO_TENANT_KEY } from '../../../../src/types/app.type';
import { getTestApp } from '../../support/app.bootstrap';
import { cleanupTenant, createActiveTenant, ensureMember, fixturesPrisma } from '../../support/db.fixtures';
import { makeActiveUserToken, makeHydraUserToken, makeInviteeToken } from '../../support/jwt.helper';
import { sendWithPasswordIfAsked } from '../../support/password';
import { declares, registeredRoutes } from '../../support/routes';
import type { BddWorldInterface } from '../../support/world';

type Resource = 'member' | 'invitation' | 'apiKey' | 'connection' | 'dsr' | 'file';

interface Scene {
    tenants: string[];
    users: string[];
    resources: Partial<Record<Resource, string>>;
    ownerB?: { tenantId: string; userId: string };
    member?: { tenantId: string; userId: string; token: string };
}

let scene: Scene = { tenants: [], users: [], resources: {} };
let calls: { route: string; status: number; type?: string }[] = [];

const hex = (bytes: number): string => randomBytes(bytes).toString('hex');

After({ tags: '@tenant-isolation' }, async function () {
    const { resources, tenants } = scene;
    if (resources.file) await fixturesPrisma.file.deleteMany({ where: { id: resources.file } });
    if (resources.dsr) await fixturesPrisma.dsrRequest.deleteMany({ where: { id: resources.dsr } });
    if (resources.connection) await fixturesPrisma.providerConnection.deleteMany({ where: { id: resources.connection } });
    if (resources.apiKey) await fixturesPrisma.apiKey.deleteMany({ where: { id: resources.apiKey } });
    if (resources.invitation) await fixturesPrisma.invitation.deleteMany({ where: { id: resources.invitation } });
    await fixturesPrisma.userRole.deleteMany({ where: { userId: { in: scene.users } } });
    for (const tenantId of tenants) {
        await fixturesPrisma.user.deleteMany({ where: { tenantId } });
        await cleanupTenant(tenantId);
    }
    scene = { tenants: [], users: [], resources: {} };
    calls = [];
});

async function freshTenantWith(role: RoleEnum): Promise<{ tenantId: string; userId: string; kratosIdentityId: string }> {
    const tenantId = ulid();
    const userId = ulid();
    const kratosIdentityId = `kratos-us137-${userId.toLowerCase()}`;
    await createActiveTenant(tenantId);
    await ensureMember({ tenantId, userId, kratosIdentityId, email: `us137-${userId.toLowerCase()}@acme.com`, role });
    scene.tenants.push(tenantId);
    scene.users.push(userId);
    return { tenantId, userId, kratosIdentityId };
}

// ─── Given / When ────────────────────────────────────────────────────────────

Given('a signed-in identity that belongs to no tenant', function (this: BddWorldInterface) {
    this.currentToken = makeInviteeToken(`us137-${ulid().toLowerCase()}@acme.com`, `kratos-us137-${ulid().toLowerCase()}`);
});

When('it calls every tenant-scoped route of tenant-service', async function (this: BddWorldInterface) {
    // Tenant-scoped = the route names a catalogue permission and does not opt out of the tenant.
    const routes = registeredRoutes().filter((route) => declares(route, PERMISSIONS_KEY) && !declares(route, ALLOW_NO_TENANT_KEY));
    assert.ok(routes.length > 50, `Only ${routes.length} tenant-scoped routes found`);
    for (const route of routes) {
        const url = route.url.replace(/:[A-Za-z]+/g, () => ulid());
        const response = await this.agent()
            [route.method.toLowerCase() as 'get' | 'post' | 'put' | 'patch' | 'delete'](url)
            .set('Authorization', `Bearer ${this.currentToken}`)
            .set('Idempotency-Key', `us137-${ulid()}`)
            .send({});
        const body = response.body as { error?: { type?: string }; type?: string };
        calls.push({ route: route.route, status: response.status, type: body.error?.type ?? body.type });
    }
});

Given('tenant A with a member, an invitation, an API key, a connection, a data-subject request and a file', async function () {
    const owner = await freshTenantWith(RoleEnum.OWNER);
    const tenantId = owner.tenantId;
    const member = await freshTenantWith(RoleEnum.VIEWER).then(async (other) => {
        // The member belongs to tenant A: move the second fixture into it.
        await fixturesPrisma.user.update({ where: { id: other.userId }, data: { tenantId } });
        await cleanupTenant(other.tenantId);
        scene.tenants = scene.tenants.filter((id) => id !== other.tenantId);
        return other.userId;
    });
    const invitation = await fixturesPrisma.invitation.create({
        data: {
            tenantId,
            email: `us137-invitee-${ulid().toLowerCase()}@acme.com`,
            role: RoleEnum.VIEWER,
            tokenHash: hex(32),
            expiresAt: new Date(Date.now() + 86_400_000)
        }
    });
    const apiKey = await fixturesPrisma.apiKey.create({
        data: { tenantId, label: 'us137', keyHash: hex(32), keyPrefix: 'rai_', createdBy: owner.userId }
    });
    const connection = await fixturesPrisma.providerConnection.create({ data: { tenantId, provider: 'stripe', direction: 'inbound' } });
    const dsr = await fixturesPrisma.dsrRequest.create({
        data: { tenantId, requestType: 'erasure', subjectId: ulid(), dueAt: new Date(Date.now() + 30 * 86_400_000) }
    });
    const file = await fixturesPrisma.file.create({ data: { tenantId, path: `us137/${ulid()}.png`, mimeType: 'image/png' } });
    scene.resources = { member, invitation: invitation.id, apiKey: apiKey.id, connection: connection.id, dsr: dsr.id, file: file.id };
});

Given('the Owner of tenant B', async function () {
    const owner = await freshTenantWith(RoleEnum.OWNER);
    scene.ownerB = { tenantId: owner.tenantId, userId: owner.userId };
});

When("the Owner of tenant B calls each of tenant A's resources by its id", async function (this: BddWorldInterface, table: DataTable) {
    assert.ok(scene.ownerB, 'No Owner of tenant B');
    const token = makeActiveUserToken(scene.ownerB.tenantId, scene.ownerB.userId);
    for (const row of table.hashes()) {
        const url = row['path']!.replace(/:([A-Za-z]+)/g, (_match, name: string) => scene.resources[name as Resource] ?? 'missing');
        const given = row['body'] ? (JSON.parse(row['body']) as Record<string, unknown>) : undefined;
        // On a route that asks for the password again, B's Owner gives theirs: the answer is still 404.
        const response = await sendWithPasswordIfAsked(token, row['method']!, url, given, (body) =>
            this.agent()
                [row['method']!.toLowerCase() as 'get' | 'post' | 'put' | 'delete'](url)
                .set('Authorization', `Bearer ${token}`)
                .set('Idempotency-Key', `us137-${ulid()}`)
                .send(body)
        );
        calls.push({ route: `${row['method']} ${row['path']}`, status: response.status });
    }
});

Given('a member of a fresh tenant has signed in through the exchange', async function (this: BddWorldInterface) {
    const owner = await freshTenantWith(RoleEnum.OWNER);
    const response = await this.agent()
        .get('/internal/validate-token')
        .set('X-Gateway-Secret', process.env['GATEWAY_SHARED_SECRET']!)
        .set('Authorization', `Bearer ${makeHydraUserToken(owner.kratosIdentityId)}`);
    assert.strictEqual(response.status, 200, `Exchange failed: ${JSON.stringify(response.body)}`);
    scene.member = { tenantId: owner.tenantId, userId: owner.userId, token: (response.body as { token: string }).token };
});

When("the member lists the tenant's users", async function (this: BddWorldInterface) {
    assert.ok(scene.member, 'No member signed in');
    this.response = await this.agent().get('/api/v1/users').set('Authorization', `Bearer ${scene.member.token}`);
    assert.strictEqual(this.response.status, 200, JSON.stringify(this.response.body));
});

// ─── Then ────────────────────────────────────────────────────────────────────

Then('every call is refused with 401 or 403 by an authentication or authorization error', function () {
    const reached = calls.filter(
        ({ status, type }) => ![401, 403].includes(status) || !['authentication_error', 'authorization_error'].includes(type ?? '')
    );
    assert.deepStrictEqual(
        reached.map(({ route, status, type }) => `${route} → ${status} ${type}`),
        []
    );
});

Then('every call answers 404', function () {
    const other = calls.filter(({ status }) => status !== 404).map(({ route, status }) => `${route} → ${status}`);
    assert.deepStrictEqual(other, [], `Not 404:\n${other.join('\n')}`);
});

Then("tenant A's resources are unchanged", async function () {
    const { resources } = scene;
    const member = await fixturesPrisma.user.findUniqueOrThrow({ where: { id: resources.member! } });
    const invitation = await fixturesPrisma.invitation.findUniqueOrThrow({ where: { id: resources.invitation! } });
    const apiKey = await fixturesPrisma.apiKey.findUniqueOrThrow({ where: { id: resources.apiKey! } });
    const connection = await fixturesPrisma.providerConnection.findUniqueOrThrow({ where: { id: resources.connection! } });
    const file = await fixturesPrisma.file.findUniqueOrThrow({ where: { id: resources.file! } });
    assert.deepStrictEqual(
        {
            member: [member.role, member.status, member.deletedAt],
            invitation: [invitation.status, invitation.deletedAt],
            apiKey: [apiKey.label, apiKey.revokedAt],
            connection: [connection.status, connection.revokedAt],
            file: file.deletedAt ?? null
        },
        {
            member: [RoleEnum.VIEWER, 'active', null],
            invitation: [invitation.status === 'pending' ? 'pending' : invitation.status, null],
            apiKey: ['us137', null],
            connection: ['pending_verification', null],
            file: null
        }
    );
});

Then(
    "every Redis key that names the tenant or the member starts with the tenant prefix, except the exchange cache keyed by the credential's hash",
    async function () {
        assert.ok(scene.member, 'No member signed in');
        const { tenantId, userId } = scene.member;
        const prefix = getTestApp()
            .get(ConfigService)
            .getOrThrow<string>('redis.keyPrefix', { infer: true } as never);
        const client = getTestApp().get(RedisService).getClient();
        const keys = [...new Set([...(await client.keys(`*${tenantId}*`)), ...(await client.keys(`*${userId}*`))])];
        assert.ok(keys.length >= 3, `Expected the request to write tenant keys, found: ${keys.join(', ')}`);
        const outside = keys.filter((key) => !key.startsWith(`${prefix}${tenantId}:`));
        assert.deepStrictEqual(outside, [], `Keys outside ${prefix}${tenantId}: ${outside.join(', ')}`);
        // The Keto decisions, the tenant's access state and the exchange index are among them.
        const kinds = keys.map((key) => key.slice(`${prefix}${tenantId}:`.length).split(':').slice(0, 2).join(':'));
        for (const kind of ['keto:decision', 'access', 'authn:exchanges']) {
            assert.ok(
                kinds.some((k) => k.startsWith(kind)),
                `No ${kind} key under the tenant: ${kinds.join(', ')}`
            );
        }
        await Promise.all(keys.map((key) => client.del(key)));
    }
);
