/** US1.4.5 — the Owner lists the API keys and revokes one. Reuses US1.4.1's fresh tenant, Owner and key. */

import { Then, When } from '@cucumber/cucumber';
import assert from 'assert';
import { ulid } from 'ulid';

import type { BddWorldInterface } from '../../support/world';
import { API_KEYS } from '../common/api-key.steps';
import { createdKeys, idOf, rawKeyOf, theOwner } from '../us1.4.1/create-api-keys.steps';

When('the Owner lists the keys', async function (this: BddWorldInterface) {
    this.response = await this.agent().get(API_KEYS).set('Authorization', `Bearer ${theOwner().token}`);
});

When('the Owner revokes that key', async function (this: BddWorldInterface) {
    const response = await this.agent()
        .delete(`${API_KEYS}/${idOf(createdKeys()[0]!)}`)
        .set('Authorization', `Bearer ${theOwner().token}`)
        .set('Idempotency-Key', `us145-${ulid()}`);
    assert.strictEqual(response.status, 204, JSON.stringify(response.body));
});

Then(
    'the list shows that key with its type, label, prefix, last4, status {string} and last_used_at, never its value',
    function (this: BddWorldInterface, status: string) {
        assert.strictEqual(this.response?.status, 200, JSON.stringify(this.response?.body));
        const raw = rawKeyOf(createdKeys()[0]!);
        const [key] = (this.response.body as { data: Record<string, unknown>[] }).data;
        assert.deepStrictEqual(
            [key!['type'], key!['label'], key!['prefix'], key!['last4'], key!['status']],
            ['secret', 'Backend', 'rai_live_', raw.slice(-4), status]
        );
        assert.ok('last_used_at' in key!, JSON.stringify(key));
        assert.ok(!JSON.stringify(this.response.body).includes(raw), 'The list shows the key');
    }
);

Then('the gateway refuses that key with 401', async function (this: BddWorldInterface) {
    const response = await this.agent()
        .get('/internal/validate-token')
        .set('X-Gateway-Secret', process.env['GATEWAY_SHARED_SECRET']!)
        .set('X-Forwarded-Method', 'POST')
        .set('X-Forwarded-Uri', '/api/v1/events')
        .set('Authorization', `Bearer ${rawKeyOf(createdKeys()[0]!)}`);
    assert.strictEqual(response.status, 401, JSON.stringify(response.body));
});
