/**
 * v5.3 publishable-key origins (API §3.4) and the widget's first load (Event Model `sdk.script_loaded`). Reuses the
 * signed-in Owner and created keys of `create-api-keys.steps.ts` (same After clean-up). The SQS message is handed to
 * the real consumer, as Event Ingestion's system envelope.
 */

import { Then, When } from '@cucumber/cucumber';
import assert from 'assert';
import * as jwt from 'jsonwebtoken';
import type { Response } from 'supertest';
import { ulid } from 'ulid';

import { ConsentConsumer } from '../../../../src/features/compliance/consent.consumer';
import { getTestApp } from '../../support/app.bootstrap';
import { fixturesPrisma } from '../../support/db.fixtures';
import { withPassword } from '../../support/password';
import type { BddWorldInterface } from '../../support/world';
import { API_KEYS } from '../common/api-key.steps';
import { createdKeys, idOf, rawKeyOf, theOwner } from '../us1.4.1/create-api-keys.steps';

let update: Response | null = null;

const theKey = () => createdKeys()[createdKeys().length - 1]!;
const dataOf = (response: Response): Record<string, unknown> => {
    const body = response.body as { data?: Record<string, unknown> } & Record<string, unknown>;
    return body.data ?? body;
};

When('the Owner sets the allowed origins of that key to {string}', async function (this: BddWorldInterface, origin: string) {
    update = await withPassword(theOwner().token, (password) =>
        this.agent()
            .put(`${API_KEYS}/${idOf(theKey())}`)
            .set('Authorization', `Bearer ${theOwner().token}`)
            .set('Idempotency-Key', `origins-${ulid()}`)
            .send({ allowed_origins: [origin], password })
    );
});

When(
    'Event Ingestion reports sdk.script_loaded for that key from {string} at {string}',
    async function (this: BddWorldInterface, origin: string, at: string) {
        const properties = { publishable_key_id: idOf(theKey()), origins: [origin], first_loaded_at: at };
        const envelope = {
            messageId: ulid(),
            eventType: 'sdk.script_loaded',
            payload: { event_type: 'sdk.script_loaded', tenant: { tenant_id: theOwner().tenantId }, properties }
        };
        await getTestApp()
            .get(ConsentConsumer)
            .handle({ MessageId: ulid(), Body: JSON.stringify(envelope) } as never);
    }
);

Then('the update answered 200 with allowed_origins {string}, no first load and no origins seen', function (origin: string) {
    assert.ok(update);
    assert.strictEqual(update.status, 200, JSON.stringify(update.body));
    const data = dataOf(update);
    assert.deepStrictEqual(data['allowed_origins'], [origin]);
    assert.strictEqual(data['first_loaded_at'], null);
    assert.strictEqual(data['origins'], null);
});

Then('api_key.updated was audited for that key, by the Owner', async function () {
    const rows = await fixturesPrisma.auditLog.findMany({ where: { action: 'api_key.updated', targetId: idOf(theKey()) } });
    assert.deepStrictEqual(
        rows.map((row) => row.actor),
        [`user:${theOwner().userId}`]
    );
});

Then('exchanging that key gives a token whose allowed_origins is {string}', async function (this: BddWorldInterface, origin: string) {
    const response = await this.agent()
        .get('/internal/validate-token')
        .set('X-Gateway-Secret', process.env['GATEWAY_SHARED_SECRET']!)
        .set('X-Api-Key', rawKeyOf(theKey()));
    assert.strictEqual(response.status, 200, JSON.stringify(response.body));
    const body = response.body as { token?: string; data?: { token?: string } };
    const claims = jwt.decode(body.token ?? body.data!.token!) as Record<string, unknown>;
    assert.deepStrictEqual(claims['allowed_origins'], [origin]);
});

Then('the update is refused with 400 {string}', function (code: string) {
    assert.ok(update);
    assert.strictEqual(update.status, 400, JSON.stringify(update.body));
    assert.ok(JSON.stringify(update.body).includes(code), JSON.stringify(update.body));
});

Then(
    'reading that key shows first_loaded_at {string} and origins {string}',
    async function (this: BddWorldInterface, firstLoadedAt: string, origin: string) {
        const response = await this.agent()
            .get(`${API_KEYS}/${idOf(theKey())}`)
            .set('Authorization', `Bearer ${theOwner().token}`);
        assert.strictEqual(response.status, 200, JSON.stringify(response.body));
        const data = dataOf(response);
        assert.strictEqual(data['first_loaded_at'], firstLoadedAt);
        assert.deepStrictEqual(data['origins'], [origin]);
    }
);
