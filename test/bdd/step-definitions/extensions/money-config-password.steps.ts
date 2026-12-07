/**
 * v5.3 R-ACT-08: a change to a Connection, an API key or the widget secret asks for the password again. Reuses US1.4.1's
 * fresh tenant and signed-in Owner (and its cleanup); Kratos is stood in by `withPassword`, which confirms only
 * `BDD_PASSWORD`.
 */

import { Then, When } from '@cucumber/cucumber';
import assert from 'assert';
import type { Response } from 'supertest';
import { ulid } from 'ulid';

import { fixturesPrisma } from '../../support/db.fixtures';
import { withPassword } from '../../support/password';
import type { BddWorldInterface } from '../../support/world';
import { API_KEYS } from '../common/api-key.steps';
import { createdKeys, idOf, theOwner } from '../us1.4.1/create-api-keys.steps';

let answer: Response | null = null;

When('the Owner sends {string} without the password', async function (this: BddWorldInterface, route: string) {
    const [method, path] = route.split(' ') as ['POST', string];
    answer = await this.agent()
        [method.toLowerCase() as 'post'](path)
        .set('Authorization', `Bearer ${theOwner().token}`)
        .set('Idempotency-Key', `t15-${ulid()}`)
        .send({ label: 'Backend', key_type: 'secret', provider: 'stripe', credentials: { signing_secret: 'whsec_t15_0123456789abcdef' } });
});

When(
    'the Owner creates a {string} key labelled {string} with the password {string}',
    async function (this: BddWorldInterface, keyType: string, label: string, password: string) {
        // Kratos is stood in for the Owner, and confirms only the right password.
        answer = await withPassword(theOwner().token, () =>
            this.agent()
                .post(API_KEYS)
                .set('Authorization', `Bearer ${theOwner().token}`)
                .set('Idempotency-Key', `t15-${ulid()}`)
                .send({ label, key_type: keyType, password })
        );
    }
);

When('the Owner lists the API keys without the password', async function (this: BddWorldInterface) {
    answer = await this.agent().get(API_KEYS).set('Authorization', `Bearer ${theOwner().token}`);
});

Then('the change is refused with {int} {string} on {string}', function (status: number, code: string, param: string) {
    assert.ok(answer);
    assert.strictEqual(answer.status, status, JSON.stringify(answer.body));
    const body = JSON.stringify(answer.body);
    assert.ok(body.includes(code) && body.includes(param), body);
});

Then('the change is refused with {int} {string}', function (status: number, code: string) {
    assert.ok(answer);
    assert.strictEqual(answer.status, status, JSON.stringify(answer.body));
    assert.ok(JSON.stringify(answer.body).includes(code), JSON.stringify(answer.body));
});

Then('the tenant has no API key and no connection', async function () {
    const { tenantId } = theOwner();
    const [keys, connections] = [
        await fixturesPrisma.apiKey.count({ where: { tenantId } }),
        await fixturesPrisma.providerConnection.count({ where: { tenantId } })
    ];
    assert.deepStrictEqual([keys, connections], [0, 0]);
});

Then('the list answers 200 with that key', function () {
    assert.ok(answer);
    assert.strictEqual(answer.status, 200, JSON.stringify(answer.body));
    const ids = (answer.body as { data: { id: string }[] }).data.map(({ id }) => id);
    assert.deepStrictEqual(ids, [idOf(createdKeys()[0]!)]);
});
