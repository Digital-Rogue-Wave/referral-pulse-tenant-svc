/** v5.7 API §3.16 — the webhooks the platform creates. Reuses US1.4.1's fresh tenant and US1.5.2's connection. */

import { Given, Then, When } from '@cucumber/cucumber';
import assert from 'assert';
import type { Response } from 'supertest';
import { ulid } from 'ulid';

import { fixturesPrisma } from '../../support/db.fixtures';
import { makeServiceToken } from '../../support/jwt.helper';
import { authoriseByLink, callsThroughNango } from '../../support/nango.fake';
import type { BddWorldInterface } from '../../support/world';
import { theOwner } from '../us1.4.1/create-api-keys.steps';
import { theConnection } from '../us1.5.2/connection-events.steps';

interface Source {
    available: boolean;
    survey_link: string | null;
    double_opt_in: boolean | null;
    first_received_at: string | null;
}

let answer: Response | null = null;

const internal = '/api/v1/internal/connections';
const source = (): Source => {
    assert.strictEqual(answer?.status, 200, JSON.stringify(answer?.body));
    return answer.body as Source;
};
const created = () => callsThroughNango().filter(({ method, path }) => path.includes('/webhooks') && (method === 'PUT' || method === 'POST'));

async function prepare(world: BddWorldInterface, sourceId: string, tenantId: string): Promise<Response> {
    return world
        .agent()
        .put(`${internal}/${theConnection().id}/sources/${sourceId}`)
        .set('Authorization', `Bearer ${makeServiceToken('campaign-service')}`)
        .send({ tenant_id: tenantId });
}

Given("the Owner has authorised the connection on the connect link's page, and tested it", async function (this: BddWorldInterface) {
    authoriseByLink(theConnection().id, 'bdd-access-token');
    const tested = await this.agent()
        .post(`/api/v1/connections/${theConnection().id}/test`)
        .set('Authorization', `Bearer ${theOwner().token}`)
        .set('Idempotency-Key', `v57-${ulid()}`);
    assert.strictEqual((tested.body as { ok: boolean }).ok, true, JSON.stringify(tested.body));
});

When('campaign-service prepares {string} twice', async function (this: BddWorldInterface, sourceId: string) {
    await prepare(this, sourceId, theOwner().tenantId);
    answer = await prepare(this, sourceId, theOwner().tenantId);
});

When('campaign-service prepares {string} for another tenant', async function (this: BddWorldInterface, sourceId: string) {
    answer = await prepare(this, sourceId, ulid());
});

When('Event Ingestion reports the first response of {string}', async function (this: BddWorldInterface, sourceId: string) {
    const report = await this.agent()
        .post(`${internal}/${theConnection().id}/verified`)
        .set('Authorization', `Bearer ${makeServiceToken('ingestion-svc')}`)
        .send({ source_id: sourceId });
    assert.strictEqual(report.status, 200, JSON.stringify(report.body));
});

Then('it is available with the survey link {string}', function (link: string) {
    assert.strictEqual(source().available, true);
    assert.strictEqual(source().survey_link, link);
});

Then(/^its double opt-in is (true|false)$/, function (expected: string) {
    assert.strictEqual(source().double_opt_in, expected === 'true');
});

Then("one webhook was created at the provider, sending to the connection's receiver", function () {
    assert.deepStrictEqual(
        created().map(({ body }) => (body as { url: string }).url),
        [`https://in.bdd.example/inbound/${theConnection().provider}/${theConnection().id}`]
    );
});

Then('Event Ingestion resolves the connection with the secret of that webhook', async function (this: BddWorldInterface) {
    const resolved = await this.agent()
        .get(`${internal}/${theConnection().provider}/${theConnection().id}`)
        .set('Authorization', `Bearer ${makeServiceToken('ingestion-svc')}`);
    const { secret } = created()[0]!.body as { secret: string };
    assert.deepStrictEqual((resolved.body as { source_signing_secrets: string[] }).source_signing_secrets, [secret]);
});

Then('connection.rotated was emitted once for it, without the secret', async function () {
    const rows = await fixturesPrisma.eventOutbox.findMany({ where: { tenantId: theOwner().tenantId, eventType: 'connection.rotated' } });
    assert.strictEqual(rows.length, 1);
    assert.ok(!JSON.stringify(rows).includes((created()[0]!.body as { secret: string }).secret));
});

Then('no response has been received yet', function () {
    assert.strictEqual(source().first_received_at, null);
});

Then('a response has been received', function () {
    assert.ok(source().first_received_at);
});

Then('the connection is unknown', function () {
    assert.strictEqual(answer?.status, 404, JSON.stringify(answer?.body));
});
