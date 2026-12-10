/**
 * US1.5.2 — activation and the connection.* events. Reuses US1.4.1's fresh tenant and signed-in Owner (and its cleanup,
 * which takes the tenant's connections and outbox rows with it). Services call with their own service tokens; the
 * provider's API is nock; Keto is the stand-in, where a service can be left without a capability.
 */

import { Given, Then, When } from '@cucumber/cucumber';
import assert from 'assert';
import nock from 'nock';
import type { Response } from 'supertest';
import { ulid } from 'ulid';

import { fixturesPrisma } from '../../support/db.fixtures';
import { makeServiceToken } from '../../support/jwt.helper';
import { clearKetoTuples, setKetoTuples } from '../../support/nock.setup';
import { withPassword } from '../../support/password';
import type { BddWorldInterface } from '../../support/world';
import { theOwner } from '../us1.4.1/create-api-keys.steps';

const WISE_SANDBOX = 'https://api.sandbox.transferwise.tech';
/** A service holding no capability in the stand-in Keto. */
const UNGRANTED_SERVICE = 'us152-ungranted-svc';

export const CREDENTIALS: Record<string, Record<string, string>> = {
    stripe: { signing_secret: 'whsec_us152_stripe_0123456789' },
    wise: { api_key: 'wise-us152-api-key-0001' },
    hubspot: { signing_secret: 'hubspot_us152_secret_01234', oauth_code: 'oauth-us152-hubspot-0001' }
};

let connection: { id: string; provider: string } | null = null;
let report: Response | null = null;
let outboxBefore = 0;

export const theConnection = (): { id: string; provider: string } => {
    assert.ok(connection, 'No connection in this scenario');
    return connection;
};

async function outbox(eventType: string): Promise<Record<string, unknown>[]> {
    const rows = await fixturesPrisma.eventOutbox.findMany({ where: { tenantId: theOwner().tenantId, eventType }, orderBy: { createdAt: 'asc' } });
    return rows
        .map((row) => (row.payload as { properties: Record<string, unknown> }).properties)
        .filter((p) => p['connection_id'] === theConnection().id);
}

async function statusOf(): Promise<string> {
    return (await fixturesPrisma.providerConnection.findUniqueOrThrow({ where: { id: theConnection().id } })).status;
}

function reportSyncFailure(world: BddWorldInterface, clientId: string, jobId: string, reason: string): Promise<Response> {
    return world
        .agent()
        .post(`/api/v1/internal/connections/${theConnection().id}/sync-failed`)
        .set('Authorization', `Bearer ${makeServiceToken(clientId)}`)
        .send({ job_id: jobId, reason });
}

// ─── Given / When ────────────────────────────────────────────────────────────

Given('the Owner has a {string} connection, pending verification', async function (this: BddWorldInterface, provider: string) {
    const response = await withPassword(theOwner().token, (password) =>
        this.agent()
            .post('/api/v1/connections')
            .set('Authorization', `Bearer ${theOwner().token}`)
            .set('Idempotency-Key', `us152-${ulid()}`)
            .send({ provider, credentials: CREDENTIALS[provider], password })
    );
    assert.strictEqual(response.status, 201, JSON.stringify(response.body));
    assert.strictEqual((response.body as { status: string }).status, 'pending_verification');
    connection = { id: (response.body as { id: string }).id, provider };
});

When("Event Ingestion reports a verified callback for the Owner's connection", async function (this: BddWorldInterface) {
    report = await this.agent()
        .post(`/api/v1/internal/connections/${theConnection().id}/verified`)
        .set('Authorization', `Bearer ${makeServiceToken('ingestion-svc')}`);
});

Given(/^Wise (accepts|refuses) the connection's api key$/, function (answer: string) {
    nock(WISE_SANDBOX)
        .get('/v1/profiles')
        .matchHeader('authorization', `Bearer ${CREDENTIALS['wise']!['api_key']}`)
        .reply(answer === 'accepts' ? 200 : 401, answer === 'accepts' ? [] : { error: 'invalid_token' });
});

When('the Owner tests the connection', async function (this: BddWorldInterface) {
    report = await this.agent()
        .post(`/api/v1/connections/${theConnection().id}/test`)
        .set('Authorization', `Bearer ${theOwner().token}`)
        .set('Idempotency-Key', `us152-${ulid()}`);
});

When(
    /^notification-service reports that job "([^"]+)" failed because "([^"]+)"$/,
    async function (this: BddWorldInterface, jobId: string, reason: string) {
        report = await reportSyncFailure(this, 'notification-svc', jobId, reason);
    }
);

When('a service without the connection_status.write capability reports a failed job', async function (this: BddWorldInterface) {
    outboxBefore = (await outbox('connection.sync_failed')).length;
    setKetoTuples(`service:${UNGRANTED_SERVICE}`, 'nothing', []);
    try {
        report = await reportSyncFailure(this, UNGRANTED_SERVICE, 'delivery-02', 'not allowed');
    } finally {
        clearKetoTuples(`service:${UNGRANTED_SERVICE}`);
    }
});

// ─── Then ────────────────────────────────────────────────────────────────────

Then('the report answers 200 and the connection is {string}', async function (status: string) {
    assert.strictEqual(report?.status, 200, JSON.stringify(report?.body));
    assert.strictEqual((report?.body as { status: string }).status, status);
    assert.strictEqual(await statusOf(), status);
});

Then('the report answers 200 and the connection is still {string}', async function (status: string) {
    assert.strictEqual(report?.status, 200, JSON.stringify(report?.body));
    assert.strictEqual(await statusOf(), status);
});

Then('connection.verified was emitted for it with source {string}', async function (source: string) {
    const events = await outbox('connection.verified');
    assert.deepStrictEqual(
        events.map((p) => [p['provider'], p['status'], p['source']]),
        [[theConnection().provider, 'active', source]]
    );
});

Then('connection.verified was emitted for it only once', async function () {
    assert.strictEqual((await outbox('connection.verified')).length, 1);
});

Then("the test answers 200, failed, with the provider's reason, and the connection stays {string}", async function (status: string) {
    assert.strictEqual(report?.status, 200, JSON.stringify(report?.body));
    const body = report?.body as { ok: boolean; failure: string | null; status: string };
    assert.strictEqual(body.ok, false);
    assert.ok(body.failure && body.failure.length > 0, 'No failure reason');
    assert.deepStrictEqual([body.status, await statusOf()], [status, status]);
    assert.strictEqual((await outbox('connection.verified')).length, 0);
});

Then('the test answers 200, passed, and the connection is {string}', async function (status: string) {
    assert.strictEqual(report?.status, 200, JSON.stringify(report?.body));
    const body = report?.body as { ok: boolean; failure: string | null; status: string };
    assert.deepStrictEqual([body.ok, body.failure, body.status, await statusOf()], [true, null, status, status]);
});

Then(
    /^connection.sync_failed was emitted with the connection's facts, the job "([^"]+)" and the reason "([^"]+)"$/,
    async function (jobId: string, reason: string) {
        const { id, provider } = theConnection();
        assert.deepStrictEqual(await outbox('connection.sync_failed'), [
            { connection_id: id, tenant_id: theOwner().tenantId, provider, direction: 'both', status: 'pending_verification', job_id: jobId, reason }
        ]);
    }
);

Then("no outbox row of the tenant holds one of the connection's credentials", async function () {
    const rows = JSON.stringify(await fixturesPrisma.eventOutbox.findMany({ where: { tenantId: theOwner().tenantId } }));
    for (const credential of Object.values(CREDENTIALS[theConnection().provider]!)) {
        assert.ok(!rows.includes(credential), `The outbox holds ${credential}`);
    }
});

Then('that report is refused with 403 and nothing more is emitted', async function () {
    assert.strictEqual(report?.status, 403, JSON.stringify(report?.body));
    assert.strictEqual((await outbox('connection.sync_failed')).length, outboxBefore);
});
