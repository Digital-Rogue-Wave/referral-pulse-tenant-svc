/**
 * US1.5.3 — the Owner rotates, revokes, lists and retrieves Connections. Reuses US1.4.1's fresh tenant and signed-in
 * Owner (and its cleanup) and US1.5.2's connection. Event Ingestion and notification-service call with their own service
 * tokens; the revocation marker is read from the real Redis Event Ingestion shares.
 */

import { After, Given, Then, When } from '@cucumber/cucumber';
import assert from 'assert';
import type { Response } from 'supertest';
import { ulid } from 'ulid';

import { RedisService } from '../../../../src/common/redis/redis.service';
import { getTestApp } from '../../support/app.bootstrap';
import { fixturesPrisma } from '../../support/db.fixtures';
import { makeServiceToken } from '../../support/jwt.helper';
import type { BddWorldInterface } from '../../support/world';
import { theOwner } from '../us1.4.1/create-api-keys.steps';
import { CREDENTIALS, theConnection } from '../us1.5.2/connection-events.steps';

const HOUR_MS = 3_600_000;

interface ReceiverView {
    signing_secret: string | null;
    previous_signing_secret: string | null;
    previous_secret_valid_until: string | null;
}

let rotatedSecret = '';
let answers: Response[] = [];

const redis = () => getTestApp().get(RedisService).getClient();
export const theRotatedSecret = (): string => rotatedSecret;
export const markerKey = (): string => `connection-revoked:${theConnection().id}`;

After({ tags: '@manage-connections or @protected-credentials' }, async function () {
    if (answers.length || rotatedSecret) {
        await redis().del(markerKey());
    }
    rotatedSecret = '';
    answers = [];
});

export function receiverLookup(world: BddWorldInterface): Promise<Response> {
    const { id, provider } = theConnection();
    return world
        .agent()
        .get(`/api/v1/internal/connections/${provider}/${id}`)
        .set('Authorization', `Bearer ${makeServiceToken('ingestion-svc')}`);
}

function credentialRead(world: BddWorldInterface): Promise<Response> {
    return world
        .agent()
        .get(`/api/v1/internal/connections/${theConnection().id}/credential`)
        .set('Authorization', `Bearer ${makeServiceToken('notification-svc')}`);
}

async function rotatedProperties(): Promise<Record<string, unknown>> {
    const rows = await fixturesPrisma.eventOutbox.findMany({ where: { tenantId: theOwner().tenantId, eventType: 'connection.rotated' } });
    assert.strictEqual(rows.length, 1, `connection.rotated rows: ${rows.length}`);
    return (rows[0]!.payload as { properties: Record<string, unknown> }).properties;
}

function withToken(world: BddWorldInterface, path: string, token: string | null): Promise<Response> {
    const request = world.agent().get(path);
    return token ? request.set('Authorization', `Bearer ${token}`) : request;
}

async function listAndRetrieve(world: BddWorldInterface, token: string | null): Promise<void> {
    answers = [await withToken(world, '/api/v1/connections', token), await withToken(world, `/api/v1/connections/${theConnection().id}`, token)];
}

// ─── Given / When ────────────────────────────────────────────────────────────

When("the Owner rotates the connection's signing secret to {string}", async function (this: BddWorldInterface, secret: string) {
    rotatedSecret = secret;
    answers = [
        await this.agent()
            .post(`/api/v1/connections/${theConnection().id}/rotate`)
            .set('Authorization', `Bearer ${theOwner().token}`)
            .set('Idempotency-Key', `us153-${ulid()}`)
            .send({ credentials: { signing_secret: secret } })
    ];
});

When('those 24 hours have passed', async function () {
    await fixturesPrisma.providerConnection.update({
        where: { id: theConnection().id },
        data: { previousSecretValidUntil: new Date(Date.now() - 1000) }
    });
});

Given('Event Ingestion and notification-service can both read the connection', async function (this: BddWorldInterface) {
    const [lookup, credential] = [await receiverLookup(this), await credentialRead(this)];
    assert.deepStrictEqual([lookup.status, credential.status], [200, 200], JSON.stringify([lookup.body, credential.body]));
});

When('the Owner revokes the connection', async function (this: BddWorldInterface) {
    answers = [
        await this.agent()
            .delete(`/api/v1/connections/${theConnection().id}`)
            .set('Authorization', `Bearer ${theOwner().token}`)
            .set('Idempotency-Key', `us153-${ulid()}`)
    ];
});

When('the Owner lists the connections and retrieves that one', async function (this: BddWorldInterface) {
    await listAndRetrieve(this, theOwner().token);
});

When('a caller without a token lists the connections and retrieves that one', async function (this: BddWorldInterface) {
    await listAndRetrieve(this, null);
});

// ─── Then ────────────────────────────────────────────────────────────────────

Then('the rotation answers 200 and shows no secret', function () {
    const [rotation] = answers;
    assert.strictEqual(rotation?.status, 200, JSON.stringify(rotation?.body));
    const shown = JSON.stringify(rotation.body);
    for (const secret of [rotatedSecret, CREDENTIALS['stripe']!['signing_secret']!]) {
        assert.ok(!shown.includes(secret), `The rotation shows ${secret}`);
    }
});

Then('connection.rotated was emitted with rotated_at and an old_secret_valid_until 24 hours later', async function () {
    const properties = await rotatedProperties();
    const rotatedAt = Date.parse(properties['rotated_at'] as string);
    const validUntil = Date.parse(properties['old_secret_valid_until'] as string);
    assert.deepStrictEqual([properties['connection_id'], validUntil - rotatedAt], [theConnection().id, 24 * HOUR_MS]);
    assert.ok(!JSON.stringify(properties).includes(rotatedSecret), 'connection.rotated carries the secret');
});

Then('Event Ingestion is given the new secret and the old one, the old one until old_secret_valid_until', async function (this: BddWorldInterface) {
    const lookup = await receiverLookup(this);
    assert.strictEqual(lookup.status, 200, JSON.stringify(lookup.body));
    const view = lookup.body as ReceiverView;
    const validUntil = (await rotatedProperties())['old_secret_valid_until'] as string;
    assert.deepStrictEqual(
        [view.signing_secret, view.previous_signing_secret, Date.parse(view.previous_secret_valid_until!)],
        [rotatedSecret, CREDENTIALS['stripe']!['signing_secret'], Date.parse(validUntil)]
    );
});

Then('Event Ingestion is given only the new secret', async function (this: BddWorldInterface) {
    const view = (await receiverLookup(this)).body as ReceiverView;
    assert.deepStrictEqual([view.signing_secret, view.previous_signing_secret, view.previous_secret_valid_until], [rotatedSecret, null, null]);
});

Then('the revocation answers 204 and the connection is {string}', async function (status: string) {
    assert.strictEqual(answers[0]?.status, 204, JSON.stringify(answers[0]?.body));
    const row = await fixturesPrisma.providerConnection.findUniqueOrThrow({ where: { id: theConnection().id } });
    assert.strictEqual(row.status, status);
    assert.ok(row.revokedAt instanceof Date, 'revoked_at is not set');
});

Then('connection.revoked was emitted for it', async function () {
    const rows = await fixturesPrisma.eventOutbox.findMany({ where: { tenantId: theOwner().tenantId, eventType: 'connection.revoked' } });
    const { id, provider } = theConnection();
    assert.deepStrictEqual(
        rows.map((row) => {
            const p = (row.payload as { properties: Record<string, unknown> }).properties;
            return [p['connection_id'], p['provider'], p['status']];
        }),
        [[id, provider, 'revoked']]
    );
});

Then("Event Ingestion's lookup of the connection answers 404 and the shared revocation marker is set", async function (this: BddWorldInterface) {
    assert.strictEqual((await receiverLookup(this)).status, 404);
    assert.strictEqual(await redis().get(markerKey()), '1');
});

Then("notification-service's credential read for the connection answers 404", async function (this: BddWorldInterface) {
    assert.strictEqual((await credentialRead(this)).status, 404);
});

Then('both answer 200 with the connection and none of its secrets', function () {
    const [list, one] = answers;
    assert.deepStrictEqual([list?.status, one?.status], [200, 200], JSON.stringify([list?.body, one?.body]));
    const listed = (list!.body as { data: { id: string }[] }).data.map(({ id }) => id);
    assert.deepStrictEqual([listed, (one!.body as { id: string }).id], [[theConnection().id], theConnection().id]);
    const shown = JSON.stringify([list!.body, one!.body]);
    assert.ok(!shown.includes(CREDENTIALS['stripe']!['signing_secret']!), 'A read shows the signing secret');
    assert.ok(!/signing_secret"|credentials"|_encrypted"/.test(shown), `A read carries a secret field: ${shown}`);
});

Then('both answer 200 with the id, provider, purpose, direction and status only', function () {
    const [list, one] = answers;
    const reduced = { id: theConnection().id, provider: 'stripe', purpose: 'billing', direction: 'inbound', status: 'pending_verification' };
    assert.deepStrictEqual([(list!.body as { data: unknown[] }).data, one!.body], [[reduced], reduced]);
});

Then('both are refused with {int}', function (status: number) {
    assert.deepStrictEqual(
        answers.map((answer) => answer.status),
        [status, status],
        JSON.stringify(answers.map((answer) => answer.body))
    );
});
