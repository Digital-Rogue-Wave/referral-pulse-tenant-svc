/**
 * US1.5.1 — the Owner creates Connections. Reuses US1.4.1's fresh tenant and signed-in Owner (and its cleanup, which
 * takes the tenant's members and connections with it); Analyst and Support members sign in through the real exchange.
 */

import { DataTable, Given, Then, When } from '@cucumber/cucumber';
import assert from 'assert';
import * as jwt from 'jsonwebtoken';
import type { Response } from 'supertest';
import { ulid } from 'ulid';

import { ROLE_GRANTS } from '../../../../src/common/auth/authz/permission-catalog';
import { RoleEnum } from '../../../../src/common/enums/role.enum';
import { ensureMember, fixturesPrisma } from '../../support/db.fixtures';
import { makeHydraUserToken } from '../../support/jwt.helper';
import { ketoChecksFor, setKetoTuples } from '../../support/nock.setup';
import type { BddWorldInterface } from '../../support/world';
import { theOwner } from '../us1.4.1/create-api-keys.steps';

/** What each provider needs on create (v5.5 API §3.16): its inbound secret, its outbound key. Tremendous and the CRMs are authorised by link. */
const CREDENTIALS: Record<string, Record<string, string> | undefined> = {
    stripe: { signing_secret: 'whsec_us151_stripe_0123456789' },
    paddle: { signing_secret: 'pdl_us151_0123456789abcdef' },
    chargebee: { basic_auth_user: 'cb-us151', basic_auth_password: 'cb-us151-password' },
    paypal: { signing_secret: 'paypal_us151_0123456789', api_key: 'paypal-us151-secret-0001' },
    tremendous: { signing_secret: 'trem_us151_0123456789ab' },
    borderless: { signing_secret: 'borderless_us151_0123456789', api_key: 'borderless-us151-secret-01' },
    runa: { signing_secret: 'runa_us151_0123456789ab', api_key: 'runa-us151-api-key-0001' },
    tango: { signing_secret: 'tango_us151_0123456789a', api_key: 'tango-us151-api-key-0001' },
    hubspot: undefined,
    salesforce: undefined,
    zapier: undefined
};
const PROVIDERS = Object.keys(CREDENTIALS);

type Connection = { id: string; provider: string; direction: string; status: string; inbound_url?: string; config?: Record<string, unknown> };

let creations: { provider: string; response: Response; credentials?: Record<string, string> }[] = [];
let checksBefore = 0;
let reads: { who: string; route: string; response: Response }[] = [];
const members: Record<string, { userId: string; token: string }> = {};

function post(world: BddWorldInterface, body: Record<string, unknown>): Promise<Response> {
    return world
        .agent()
        .post('/api/v1/connections')
        .set('Authorization', `Bearer ${theOwner().token}`)
        .set('Idempotency-Key', `us151-${ulid()}`)
        .send(body);
}

async function create(
    world: BddWorldInterface,
    provider: string,
    credentials = CREDENTIALS[provider],
    config?: Record<string, unknown>
): Promise<Response> {
    const response = await post(world, { provider, ...(credentials ? { credentials } : {}), ...(config ? { config } : {}) });
    creations.push({ provider, response, credentials });
    return response;
}

const subject = (): string => `user:${theOwner().userId}`;
const managing = (check: { namespace: string; relation: string }): boolean => check.namespace === 'api_keys' && check.relation === 'manage';
const connectionOf = (provider: string): Connection => {
    const created = creations.find((entry) => entry.provider === provider && entry.response.status === 201);
    assert.ok(created, `No ${provider} connection created`);
    return created.response.body as Connection;
};

// ─── Given / When ────────────────────────────────────────────────────────────

When('the Owner creates these connections', async function (this: BddWorldInterface, table: DataTable) {
    creations = [];
    checksBefore = ketoChecksFor(subject()).filter(managing).length;
    for (const row of table.hashes()) {
        await create(this, row['provider']!, JSON.parse(row['credentials']!), row['config'] ? JSON.parse(row['config']) : undefined);
    }
});

When('the Owner creates a {string} connection', async function (this: BddWorldInterface, provider: string) {
    await create(this, provider);
});

Given('the Owner has created a {string} and a {string} connection', async function (this: BddWorldInterface, first: string, second: string) {
    creations = [];
    for (const provider of [first, second]) {
        const response = await create(this, provider);
        assert.strictEqual(response.status, 201, JSON.stringify(response.body));
    }
});

Given(
    "an Analyst, a Campaign Manager and a Support Agent of the tenant have signed in, Keto holding their roles' tuples",
    async function (this: BddWorldInterface) {
        const { tenantId } = theOwner();
        for (const [who, role] of [
            ['Analyst', RoleEnum.VIEWER],
            ['Campaign Manager', RoleEnum.OPERATOR],
            ['Support Agent', RoleEnum.SUPPORT]
        ] as const) {
            const userId = ulid();
            const kratosIdentityId = `kratos-us151-${userId.toLowerCase()}`;
            await ensureMember({ tenantId, userId, kratosIdentityId, email: `us151-${userId.toLowerCase()}@acme.com`, role });
            setKetoTuples(`user:${userId}`, tenantId, ROLE_GRANTS[role]);
            const response = await this.agent()
                .get('/internal/validate-token')
                .set('X-Gateway-Secret', process.env['GATEWAY_SHARED_SECRET']!)
                .set('Authorization', `Bearer ${makeHydraUserToken(kratosIdentityId)}`);
            assert.strictEqual(response.status, 200, `Exchange failed: ${JSON.stringify(response.body)}`);
            members[who] = { userId, token: (response.body as { token: string }).token };
        }
    }
);

async function readAll(world: BddWorldInterface, who: string, token: string): Promise<void> {
    const list = await world.agent().get('/api/v1/connections').set('Authorization', `Bearer ${token}`);
    reads.push({ who, route: 'GET /v1/connections', response: list });
    for (const { response } of creations) {
        const { id } = response.body as Connection;
        reads.push({
            who,
            route: `GET /v1/connections/${id}`,
            response: await world.agent().get(`/api/v1/connections/${id}`).set('Authorization', `Bearer ${token}`)
        });
    }
}

When('the Owner lists the connections and retrieves each one', async function (this: BddWorldInterface) {
    reads = [];
    await readAll(this, 'Owner', theOwner().token);
});

When('each of them lists the connections and retrieves each one', async function (this: BddWorldInterface) {
    reads = [];
    for (const who of Object.keys(members)) {
        await readAll(this, who, members[who]!.token);
    }
});

When('the Owner creates one connection for each provider', async function (this: BddWorldInterface) {
    creations = [];
    for (const provider of PROVIDERS) {
        await create(this, provider);
    }
});

// ─── Then ────────────────────────────────────────────────────────────────────

Then('each creation answered 201 with status pending_verification', function () {
    assert.deepStrictEqual(
        creations.map(({ provider, response }) => [provider, response.status, (response.body as Connection).status]),
        creations.map(({ provider }) => [provider, 201, 'pending_verification'])
    );
});

Then('Keto was asked api_keys:manage for each creation', function () {
    const asked = ketoChecksFor(subject()).filter(managing).length - checksBefore;
    assert.strictEqual(asked, creations.length, `Keto asked ${asked} times for ${creations.length} creations`);
});

Then('a Chargebee connection keeps its IP allowlist in its config', async function () {
    const { id } = connectionOf('chargebee');
    const row = await fixturesPrisma.providerConnection.findUniqueOrThrow({ where: { id } });
    const config = row.config as Record<string, unknown>;
    assert.deepStrictEqual(config['allowedIps'] ?? config['allowed_ips'], ['3.209.65.25', '3.215.11.205']);
});

Then("that creation is refused with 403 although the Owner's token still lists api_keys:manage", function () {
    const last = creations[creations.length - 1]!;
    assert.strictEqual(last.response.status, 403, JSON.stringify(last.response.body));
    assert.ok((jwt.decode(theOwner().token) as { perms: string[] }).perms.includes('api_keys:manage'));
});

Then('every read answered 200 and none holds a credential, a signing secret or anything encrypted', function () {
    assert.ok(reads.length >= 3, `${reads.length} reads`);
    const secrets = creations.flatMap(({ credentials }) => Object.values(credentials ?? {}));
    for (const { route, response } of reads) {
        assert.strictEqual(response.status, 200, `${route}: ${JSON.stringify(response.body)}`);
        const wire = JSON.stringify(response.body);
        for (const secret of secrets) {
            assert.ok(!wire.includes(secret), `${route} returns a credential: ${secret}`);
        }
        assert.ok(!/credential|signing_secret|encrypted|api_key|oauth_code/.test(wire), `${route}: ${wire}`);
    }
});

Then('the Support Agent is refused with 403', function () {
    const passed = reads.filter(({ who, response }) => who === 'Support Agent' && response.status !== 403);
    assert.deepStrictEqual(
        passed.map(({ route, response }) => `${route} → ${response.status}`),
        []
    );
});

Then(/^the (Analyst|Campaign Manager) is shown only the id, provider, purpose, direction and status of each connection$/, function (who: string) {
    const [list, ...ones] = reads.filter((read) => read.who === who).map(({ response }) => response.body as unknown);
    const expected = creations.map(({ provider, response }) => {
        const { id, purpose, direction, status } = response.body as Connection & { purpose: string };
        return { id, provider, purpose, direction, status };
    });
    const byId = (a: { id: string }, b: { id: string }): number => a.id.localeCompare(b.id);
    assert.deepStrictEqual((list as { data: { id: string }[] }).data.sort(byId), [...expected].sort(byId));
    assert.deepStrictEqual(ones, expected);
});

Then('none of their tokens lists api_keys:manage', function () {
    for (const who of Object.keys(members)) {
        const perms = (jwt.decode(members[who]!.token) as { perms: string[] }).perms;
        assert.ok(!perms.includes('api_keys:manage'), `${who} holds api_keys:manage`);
    }
});

Then('each connection has the direction of the provider matrix, and an inbound URL exactly when it receives callbacks', function (table: DataTable) {
    assert.deepStrictEqual(
        creations.map(({ provider, response }) => {
            const body = response.body as Connection;
            const expected = body.inbound_url === `https://in.bdd.example/inbound/${provider}/${body.id}`;
            return {
                provider,
                status: response.status,
                direction: body.direction,
                inbound_url: 'inbound_url' in body ? (expected ? 'yes' : body.inbound_url) : 'no'
            };
        }),
        table.hashes().map((row) => ({ provider: row['provider'], status: 201, direction: row['direction'], inbound_url: row['inbound_url'] }))
    );
});

Then("asking for another direction than the provider's is refused with 400 on direction", async function (this: BddWorldInterface) {
    const asked: string[] = [];
    for (const [provider, direction] of [
        ['paddle', 'outbound'],
        ['borderless', 'inbound'],
        ['zapier', 'both']
    ]) {
        const response = await post(this, { provider, direction, ...(CREDENTIALS[provider] ? { credentials: CREDENTIALS[provider] } : {}) });
        const error = (response.body as { error?: { param?: string } }).error;
        asked.push(`${provider}/${direction} → ${response.status} ${error?.param}`);
    }
    assert.deepStrictEqual(asked, ['paddle/outbound → 400 direction', 'borderless/inbound → 400 direction', 'zapier/both → 400 direction']);
});
