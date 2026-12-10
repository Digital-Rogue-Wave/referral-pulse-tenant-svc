/**
 * API Key Step Definitions
 *
 * Multi-step flows that need to carry the created key id / raw secret between requests
 * (create → rotate), which the generic common.steps cannot express on their own.
 */

import { When, Then } from '@cucumber/cucumber';
import assert from 'assert';
import { withPassword } from '../../support/password';
import type { BddWorldInterface } from '../../support/world';
import { API_KEYS } from '../common/api-key.steps';

Then('the response rawKey should differ from the created key', function (this: BddWorldInterface) {
    assert.ok(this.response, 'No HTTP response');
    const body = this.response.body as { raw_key?: string };
    assert.ok(body.raw_key, 'Rotated response has no raw_key');
    assert.notStrictEqual(body.raw_key, this.lastRawKey, 'Rotated raw_key should differ from the original');
});

Then('the response should be the same API key as the first attempt', function (this: BddWorldInterface) {
    assert.ok(this.response, 'No HTTP response');
    assert.strictEqual((this.response.body as { id?: string }).id, this.lastApiKeyId);
    assert.strictEqual(this.response.headers['idempotent-replayed'], 'true');
});

When('I create an API key with Idempotency-Key {string}', async function (this: BddWorldInterface, key: string) {
    this.response = await withPassword(this.currentToken, (password) =>
        this.agent()
            .post(API_KEYS)
            .set('Authorization', `Bearer ${this.currentToken}`)
            .set('Idempotency-Key', key)
            .send({ label: 'Retried key', key_type: 'secret', password })
    );
    const body = this.response.body as { id?: string };
    this.lastApiKeyId ??= body.id ?? null;
});
