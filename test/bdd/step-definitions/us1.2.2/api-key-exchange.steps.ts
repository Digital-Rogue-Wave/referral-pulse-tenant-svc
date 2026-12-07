/**
 * US1.2.2 — the gateway's API-key exchange. Keys are created by the tenant's Owner through the real API (or, for the
 * pre-v5.2 case, written with the legacy hash); every key a scenario makes is deleted afterwards.
 */

import { After, Given, Then, When } from '@cucumber/cucumber';
import assert from 'assert';
import { createHash, createHmac, randomBytes } from 'crypto';
import * as jwt from 'jsonwebtoken';
import { ulid } from 'ulid';

import { fixturesPrisma } from '../../support/db.fixtures';
import { BDD_OWNER, makeActiveUserToken } from '../../support/jwt.helper';
import { withPassword } from '../../support/password';
import type { BddWorldInterface } from '../../support/world';

interface CreatedKey {
    id: string;
    tenantId: string;
    rawKey: string;
}

let key: CreatedKey | null = null;
let createdIds: string[] = [];

After({ tags: '@api-key-exchange' }, async function () {
    if (createdIds.length > 0) {
        await fixturesPrisma.apiKey.deleteMany({ where: { id: { in: createdIds } } });
    }
    key = null;
    createdIds = [];
});

function theKey(): CreatedKey {
    assert.ok(key, 'No API key in this scenario');
    return key;
}

function exchange(world: BddWorldInterface, rawKey: string) {
    return world.agent().get('/internal/validate-token').set('X-Gateway-Secret', process.env['GATEWAY_SHARED_SECRET']!).set('X-Api-Key', rawKey);
}

function issuedClaims(world: BddWorldInterface): { token: string; payload: jwt.JwtPayload & Record<string, unknown> } {
    const body = world.response!.body as { token?: string; data?: { token?: string } };
    const token = body.token ?? body.data?.token;
    assert.ok(token, `No internal JWT in the exchange response: ${JSON.stringify(body)}`);
    return { token, payload: jwt.decode(token) as jwt.JwtPayload & Record<string, unknown> };
}

// ─── Given / When ────────────────────────────────────────────────────────────

Given(
    /^the Owner of tenant "([^"]+)" has created a "(secret|publishable)" API key$/,
    async function (this: BddWorldInterface, tenantId: string, keyType: string) {
        const token = makeActiveUserToken(tenantId);
        const response = await withPassword(token, (password) =>
            this.agent()
                .post('/api/v1/api-keys')
                .set('Authorization', `Bearer ${token}`)
                .set('Idempotency-Key', `us122-${ulid()}`)
                .send({ label: `US1.2.2 ${keyType}`, key_type: keyType, password })
        );
        assert.strictEqual(response.status, 201, JSON.stringify(response.body));
        const body = response.body as { id: string; raw_key: string };
        key = { id: body.id, tenantId, rawKey: body.raw_key };
        createdIds.push(body.id);
    }
);

Given(
    /^tenant "([^"]+)" has a "(secret|publishable)" API key stored with the pre-v5\.2 peppered hash$/,
    async function (tenantId: string, keyType: string) {
        const rawKey = `${keyType === 'publishable' ? 'rai_pub_' : 'rai_live_'}${randomBytes(32).toString('base64url')}`;
        const id = ulid();
        await fixturesPrisma.apiKey.create({
            data: {
                id,
                tenantId,
                label: 'US1.2.2 legacy',
                keyType,
                keyPrefix: rawKey.slice(-4),
                keyHash: createHmac('sha256', process.env['API_KEY_HASH_PEPPER']!).update(rawKey, 'utf8').digest('hex'),
                createdBy: BDD_OWNER.userId
            }
        });
        key = { id, tenantId, rawKey };
        createdIds.push(id);
    }
);

Given('the gateway has exchanged that API key successfully, so it is cached', async function (this: BddWorldInterface) {
    const response = await exchange(this, theKey().rawKey);
    assert.strictEqual(response.status, 200, JSON.stringify(response.body));
});

When('the gateway exchanges that API key', async function (this: BddWorldInterface) {
    this.response = await exchange(this, theKey().rawKey);
});

When('the Owner revokes that API key', async function (this: BddWorldInterface) {
    const { id, tenantId } = theKey();
    const token = makeActiveUserToken(tenantId);
    const response = await withPassword(token, (password) =>
        this.agent()
            .delete(`/api/v1/api-keys/${id}`)
            .set('Authorization', `Bearer ${token}`)
            .set('Idempotency-Key', `us122-revoke-${ulid()}`)
            .send({ password })
    );
    assert.ok([200, 204].includes(response.status), `Revoke answered ${response.status}: ${JSON.stringify(response.body)}`);
});

When(/^the raw API key is sent straight to "([^"]+)" as a bearer token$/, async function (this: BddWorldInterface, path: string) {
    this.response = await this.agent().get(path).set('Authorization', `Bearer ${theKey().rawKey}`);
});

When(/^the raw API key is sent straight to "([^"]+)" in X-Api-Key$/, async function (this: BddWorldInterface, path: string) {
    this.response = await this.agent().get(path).set('X-Api-Key', theKey().rawKey);
});

When(/^the internal JWT it returned is sent to "([^"]+)"$/, async function (this: BddWorldInterface, path: string) {
    assert.strictEqual(this.response!.status, 200, JSON.stringify(this.response!.body));
    const { token } = issuedClaims(this);
    this.response = await this.agent().get(path).set('Authorization', `Bearer ${token}`);
});

// ─── Then ────────────────────────────────────────────────────────────────────

Then(
    /^the internal JWT carries source "api_key", key_type "(secret|publishable)", the key's id and tenant, and no perms$/,
    function (this: BddWorldInterface, keyType: string) {
        const { payload } = issuedClaims(this);
        const { id, tenantId } = theKey();
        assert.deepStrictEqual(
            {
                tenant_id: payload['tenant_id'],
                source: payload['source'],
                key_type: payload['key_type'],
                key_id: payload['key_id'],
                user_id: payload['user_id'],
                perms: payload['perms']
            },
            { tenant_id: tenantId, source: 'api_key', key_type: keyType, key_id: id, user_id: null, perms: [] }
        );
        assert.ok(payload.exp && payload.iat && payload.exp - payload.iat <= 15 * 60, 'The JWT must be short-lived');
    }
);

Then("the key's stored hash is now the SHA-256 of the key", async function () {
    const { id, rawKey } = theKey();
    const row = await fixturesPrisma.apiKey.findUniqueOrThrow({ where: { id }, select: { keyHash: true } });
    assert.strictEqual(row.keyHash, createHash('sha256').update(rawKey, 'utf8').digest('hex'));
});
