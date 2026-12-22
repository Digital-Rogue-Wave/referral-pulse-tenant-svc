/**
 * US1.5.9, 1.5.11, 1.5.13 and 1.5.16 — what v5.5 adds to Connections. Reuses US1.4.1's fresh tenant and signed-in Owner
 * (and its cleanup) and US1.5.2's connection; Nango and the provider behind it are support/nango.fake.ts.
 */

import { DataTable, Given, Then, When } from '@cucumber/cucumber';
import assert from 'assert';
import nock from 'nock';
import type { Response } from 'supertest';
import { ulid } from 'ulid';

import { ConfigService } from '@nestjs/config';

import { getTestApp } from '../../support/app.bootstrap';
import { fixturesPrisma } from '../../support/db.fixtures';
import { authoriseByLink, callsThroughNango, heldByNango, providerRefusesWith } from '../../support/nango.fake';
import type { BddWorldInterface } from '../../support/world';
import { theOwner } from '../us1.4.1/create-api-keys.steps';
import { connectionBody, theConnection } from '../us1.5.2/connection-events.steps';

const CAMPAIGN_ID = ulid();

let answer: Response | null = null;
let handedOver: Record<string, unknown> | null = null;

function send(world: BddWorldInterface, method: 'get' | 'post', path: string, body?: object): Promise<Response> {
    return world
        .agent()
        [method](`/api/v1/connections${path}`)
        .set('Authorization', `Bearer ${theOwner().token}`)
        .set('Idempotency-Key', `v55-${ulid()}`)
        .send(body);
}

const assertStatus = (status: number): void => assert.strictEqual(answer?.status, status, JSON.stringify(answer?.body));
const errorCode = (): string | undefined => (answer?.body as { error?: { code?: string } }).error?.code;

// ─── US1.5.9 ─────────────────────────────────────────────────────────────────

Given("the Owner has authorised the connection on the connect link's page", function () {
    authoriseByLink(theConnection().id, 'bdd-access-token');
});

Given("the provider refuses Nango's calls with {int}", function (status: number) {
    providerRefusesWith(status);
});

// ─── US1.5.11 ────────────────────────────────────────────────────────────────

When("the Owner asks for the CRM's lists", async function (this: BddWorldInterface) {
    answer = await send(this, 'get', `/${theConnection().id}/lists`);
});

Then('the lists are {string} with {int} contacts, and no list of companies', function (name: string, size: number) {
    assertStatus(200);
    const body = answer!.body as { data?: unknown } | unknown[];
    assert.deepStrictEqual(Array.isArray(body) ? body : body.data, [{ id: '11', name, size }]);
});

Given('notification-service accepts a CRM list', function () {
    handedOver = null;
    nock('http://localhost:4444').post('/oauth2/token').reply(200, { access_token: 'tenant-svc-token', expires_in: 3600, token_type: 'bearer' });
    const { url } = getTestApp().get(ConfigService).getOrThrow<{ notifications: { url: string } }>('services').notifications;
    nock(url)
        .post('/api/v1/internal/crm-list-syncs')
        .reply(202, (_uri, body) => {
            handedOver = body as Record<string, unknown>;
            return {};
        });
});

When(
    /^the Owner enrolls list "([^"]+)" (without confirming the lawful basis|with the lawful basis confirmed)$/,
    async function (this: BddWorldInterface, listId: string, basis: string) {
        const confirmed = basis.startsWith('with the') ? { lawful_basis_confirmed: true } : {};
        answer = await send(this, 'post', `/${theConnection().id}/sync`, { list_id: listId, campaign_id: CAMPAIGN_ID, ...confirmed });
    }
);

Then('the enrollment is refused with {int} {string}', function (status: number, code: string) {
    assertStatus(status);
    assert.strictEqual(errorCode(), code);
});

Then('the enrollment answers 202 with the import_id notification-service was given', function () {
    assertStatus(202);
    assert.deepStrictEqual(handedOver, {
        import_id: (answer!.body as { import_id: string }).import_id,
        tenant_id: theOwner().tenantId,
        connection_id: theConnection().id,
        provider: 'hubspot',
        list_id: '11',
        campaign_id: CAMPAIGN_ID,
        attribute_mapping: {},
        requested_by: theOwner().userId
    });
});

// ─── US1.5.13 ────────────────────────────────────────────────────────────────

When('the Owner adds the restricted key {string}', async function (this: BddWorldInterface, key: string) {
    answer = await send(this, 'post', `/${theConnection().id}/rotate`, { credentials: { restricted_key: key } });
});

Then("the connection's direction is {string}, announced by connection.rotated", async function (direction: string) {
    assertStatus(200);
    assert.strictEqual((answer!.body as { direction: string }).direction, direction);
    const rows = await fixturesPrisma.eventOutbox.findMany({ where: { tenantId: theOwner().tenantId, eventType: 'connection.rotated' } });
    assert.deepStrictEqual(
        rows.map((row) => (row.payload as { properties: Record<string, unknown> }).properties['direction']),
        [direction]
    );
});

Then('Nango holds the key {string} and tenant_db does not', async function (key: string) {
    assert.strictEqual(heldByNango(theConnection().id)?.credentials['username'], key);
    const { tenantId } = theOwner();
    const stored = JSON.stringify([
        await fixturesPrisma.providerConnection.findMany({ where: { tenantId } }),
        await fixturesPrisma.eventOutbox.findMany({ where: { tenantId } }),
        await fixturesPrisma.auditLog.findMany({ where: { tenantId } }),
        answer!.body
    ]);
    assert.ok(!stored.includes(key), 'The restricted key is stored or returned');
});

Then('the provider received, through Nango', function (table: DataTable) {
    assert.deepStrictEqual(
        callsThroughNango().map(({ method, path }) => `${method} ${path}`),
        table.hashes().map(({ call }) => call)
    );
});

Then('that key is refused with {int}', function (status: number) {
    assertStatus(status);
});

// ─── US1.5.16 ────────────────────────────────────────────────────────────────

When('the Owner connects {string}', async function (this: BddWorldInterface, provider: string) {
    answer = await send(this, 'post', '', connectionBody(provider));
});

When('the Owner connects {string} with the field {string}', async function (this: BddWorldInterface, provider: string, field: string) {
    answer = await send(this, 'post', '', { ...connectionBody(provider), [field]: theConnection().id });
});

Then('that is refused with {int} {string}', function (status: number, code: string) {
    assertStatus(status);
    assert.strictEqual(errorCode(), code);
});

Then('that is accepted with {int}', function (status: number) {
    assertStatus(status);
});
