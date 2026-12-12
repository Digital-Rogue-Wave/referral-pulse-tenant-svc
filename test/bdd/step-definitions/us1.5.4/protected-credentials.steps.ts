/**
 * US1.5.4 — Connection credentials stay sealed in tenant-service and leave it only on the record. Reuses US1.4.1's fresh
 * tenant and signed-in Owner (and its cleanup), US1.5.2's connection and US1.5.3's rotate/revoke steps. Services call
 * with their own tokens; Event Ingestion is a fresh subject the stand-in Keto grants only its receiver capability.
 */

import { Given, Then, When } from '@cucumber/cucumber';
import assert from 'assert';
import type { Response } from 'supertest';
import { ulid } from 'ulid';

import { fixturesPrisma } from '../../support/db.fixtures';
import { makeServiceToken } from '../../support/jwt.helper';
import { heldByNango } from '../../support/nango.fake';
import { clearKetoTuples, setKetoTuples } from '../../support/nock.setup';
import type { BddWorldInterface } from '../../support/world';
import { theOwner } from '../us1.4.1/create-api-keys.steps';
import { CREDENTIALS, theConnection } from '../us1.5.2/connection-events.steps';
import { receiverLookup, theRotatedSecret } from '../us1.5.3/manage-connections.steps';

interface ReceiverView {
    connection_id: string;
    signing_secret: string | null;
    previous_signing_secret: string | null;
    previous_secret_valid_until: string | null;
}

let edgeClient = '';
let answers: Response[] = [];

function credentialRead(world: BddWorldInterface, token: string): Promise<Response> {
    return world.agent().get(`/api/v1/internal/connections/${theConnection().id}/credential`).set('Authorization', `Bearer ${token}`);
}

async function auditedReads(action: string, actor: string): Promise<number> {
    const rows = await fixturesPrisma.auditLog.findMany({ where: { action, targetId: theConnection().id } });
    assert.ok(
        rows.every((row) => row.actor === actor),
        `Audit rows by others: ${JSON.stringify(rows.map((row) => row.actor))}`
    );
    return rows.length;
}

// ─── AC1 ─────────────────────────────────────────────────────────────────────

Given('Event Ingestion holds only its provider_connection.read capability', function () {
    // A fresh subject per scenario: service decisions are cached in Redis by subject.
    edgeClient = `us154-ingestion-${ulid().toLowerCase()}`;
    setKetoTuples(`service:${edgeClient}`, 'provider_connection.read', ['services:call']);
});

When('Event Ingestion looks the connection up by its id and asks for its credential', async function (this: BddWorldInterface) {
    const { id, provider } = theConnection();
    const token = makeServiceToken(edgeClient);
    try {
        answers = [
            await this.agent().get(`/api/v1/internal/connections/${provider}/${id}`).set('Authorization', `Bearer ${token}`),
            await credentialRead(this, token)
        ];
    } finally {
        clearKetoTuples(`service:${edgeClient}`);
    }
});

Then("the lookup answers 200 with the connection's signing secret and no OAuth token", function () {
    const [lookup] = answers;
    assert.strictEqual(lookup?.status, 200, JSON.stringify(lookup?.body));
    const view = lookup.body as ReceiverView;
    assert.deepStrictEqual([view.connection_id, view.signing_secret], [theConnection().id, CREDENTIALS['paypal']!['signing_secret']]);
    const shown = JSON.stringify(lookup.body);
    assert.ok(!shown.includes(CREDENTIALS['paypal']!['api_key']!), 'The lookup carries the outbound credential');
    assert.ok(!/oauth_code"|api_key"|credentials"/.test(shown), `The lookup carries an outbound field: ${shown}`);
});

Then("the lookup answers 200 without the CRM's token, which tenant_db does not hold either", async function () {
    const [lookup] = answers;
    assert.strictEqual(lookup?.status, 200, JSON.stringify(lookup?.body));
    const row = await fixturesPrisma.providerConnection.findUniqueOrThrow({ where: { id: theConnection().id } });
    assert.strictEqual(row.credentialsEncrypted, null);
    assert.ok(!JSON.stringify([lookup.body, row]).includes(heldByNango(theConnection().id)!.credentials['access_token']!));
});

Then("each read gave the CRM's token {string}", function (token: string) {
    assert.deepStrictEqual(
        answers.map((answer) => (answer.body as { credentials: unknown }).credentials),
        [{ api_key: token }, { api_key: token }]
    );
});

Then('the credential read is refused with 403', function () {
    assert.strictEqual(answers[1]?.status, 403, JSON.stringify(answers[1]?.body));
});

// ─── AC2 ─────────────────────────────────────────────────────────────────────

When("notification-service reads the connection's credential twice", async function (this: BddWorldInterface) {
    const token = makeServiceToken('notification-svc');
    answers = [await credentialRead(this, token), await credentialRead(this, token)];
    assert.deepStrictEqual(
        answers.map((answer) => answer.status),
        [200, 200],
        JSON.stringify(answers.map((answer) => answer.body))
    );
});

Then(
    /^the audit log (?:still )?holds (\d+) "([^"]+)" rows by "([^"]+)" for the connection$/,
    async function (count: string, action: string, actor: string) {
        assert.strictEqual(await auditedReads(action, actor), Number(count));
    }
);

Then(
    "Event Ingestion's next lookup gives the new signing secret, the old one only until old_secret_valid_until",
    async function (this: BddWorldInterface) {
        const view = (await receiverLookup(this)).body as ReceiverView;
        assert.deepStrictEqual([view.signing_secret, view.previous_signing_secret], [theRotatedSecret(), CREDENTIALS['paypal']!['signing_secret']]);
        const row = await fixturesPrisma.providerConnection.findUniqueOrThrow({ where: { id: theConnection().id } });
        assert.strictEqual(Date.parse(view.previous_secret_valid_until!), row.previousSecretValidUntil!.getTime());
    }
);

// ─── AC3 ─────────────────────────────────────────────────────────────────────

Then("tenant_db holds the connection's api key only sealed, and no outbox row carries it", async function () {
    const apiKey = CREDENTIALS['borderless']!['api_key']!;
    const row = await fixturesPrisma.providerConnection.findUniqueOrThrow({ where: { id: theConnection().id } });
    assert.ok(row.credentialsEncrypted, 'No sealed credential is stored');
    assert.ok(!JSON.stringify(row).includes(apiKey), 'The connection row holds the api key in clear');
    const outbox = await fixturesPrisma.eventOutbox.findMany({ where: { tenantId: theOwner().tenantId } });
    assert.ok(outbox.length > 0, 'connection.created is not in the outbox');
    assert.ok(!JSON.stringify(outbox).includes(apiKey), 'An outbox row carries the api key');
});

When("the payout worker reads the connection's credential", async function (this: BddWorldInterface) {
    answers = [await credentialRead(this, makeServiceToken('payout-worker'))];
});

Then("the read answers 200 with the api key in clear and the connection's config", function () {
    const [read] = answers;
    assert.strictEqual(read?.status, 200, JSON.stringify(read?.body));
    const body = read.body as { connection_id: string; credentials: unknown; config: unknown };
    assert.deepStrictEqual([body.connection_id, body.credentials], [theConnection().id, { api_key: CREDENTIALS['borderless']!['api_key'] }]);
    assert.ok(body.config && typeof body.config === 'object', `No config: ${JSON.stringify(read.body)}`);
});

When("the Owner's own token asks for the connection's credential", async function (this: BddWorldInterface) {
    answers = [await credentialRead(this, theOwner().token)];
});

Then('that read is refused with 403', function () {
    assert.strictEqual(answers[0]?.status, 403, JSON.stringify(answers[0]?.body));
});
