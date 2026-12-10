/**
 * US1.4.2 — the Owner revokes an API key. Reuses US1.4.1's fresh tenant, signed-in Owner and created keys (and their
 * cleanup); the key is presented to the gateway exchange as Traefik forwards it (`X-Api-Key`).
 */

import { Then, When } from '@cucumber/cucumber';
import assert from 'assert';
import { createHash } from 'crypto';
import type { Response } from 'supertest';
import { ulid } from 'ulid';

import { RedisService } from '../../../../src/common/redis/redis.service';
import { getTestApp } from '../../support/app.bootstrap';
import { fixturesPrisma } from '../../support/db.fixtures';
import { withPassword } from '../../support/password';
import type { BddWorldInterface } from '../../support/world';
import { API_KEYS } from '../common/api-key.steps';
import { createdKeys, idOf, rawKeyOf, theOwner } from '../us1.4.1/create-api-keys.steps';

let exchange: Response | null = null;
let revocation: Response | null = null;
let attempts: { action: string; status: number }[] = [];
let revokedAt: Date | null = null;

const theKey = () => {
    const [key] = createdKeys();
    assert.ok(key, 'No key created in this scenario');
    return key;
};

/** The gateway's API-key cache entry (v5.2 DB Model §3 `apikey:{key_hash}`, global by design). */
const cacheKey = (): string => `apikey:${createHash('sha256').update(rawKeyOf(theKey()), 'utf8').digest('hex')}`;
const cached = async (): Promise<unknown> => getTestApp().get(RedisService).get(cacheKey(), { tenantScoped: false });

function exchangeKey(world: BddWorldInterface): Promise<Response> {
    return world
        .agent()
        .get('/internal/validate-token')
        .set('X-Gateway-Secret', process.env['GATEWAY_SHARED_SECRET']!)
        .set('X-Api-Key', rawKeyOf(theKey()));
}

function revoke(world: BddWorldInterface, reason: string): Promise<Response> {
    return withPassword(theOwner().token, (password) =>
        world
            .agent()
            .delete(`${API_KEYS}/${idOf(theKey())}`)
            .query({ reason })
            .set('Authorization', `Bearer ${theOwner().token}`)
            .set('Idempotency-Key', `us142-${ulid()}`)
            .send({ password })
    );
}

// ─── When ────────────────────────────────────────────────────────────────────

When('the gateway exchanges the key', async function (this: BddWorldInterface) {
    attempts = [];
    revokedAt = null;
    exchange = await exchangeKey(this);
});

When(/^the Owner revokes the key because "([^"]+)"$/, async function (this: BddWorldInterface, reason: string) {
    revocation = await revoke(this, reason);
    revokedAt = (await fixturesPrisma.apiKey.findUniqueOrThrow({ where: { id: idOf(theKey()) } })).revokedAt;
});

When('the Owner tries to revoke it again, rotate it and relabel it', async function (this: BddWorldInterface) {
    const { token } = theOwner();
    const id = idOf(theKey());
    const again = await revoke(this, 'again');
    const rotate = await withPassword(token, (password) =>
        this.agent()
            .post(`${API_KEYS}/${id}/rotate`)
            .set('Authorization', `Bearer ${token}`)
            .set('Idempotency-Key', `us142-${ulid()}`)
            .send({ password })
    );
    const relabel = await withPassword(token, (password) =>
        this.agent()
            .put(`${API_KEYS}/${id}`)
            .set('Authorization', `Bearer ${token}`)
            .set('Idempotency-Key', `us142-${ulid()}`)
            .send({ label: 'Back again', password })
    );
    attempts = [
        { action: 'revoke', status: again.status },
        { action: 'rotate', status: rotate.status },
        { action: 'relabel', status: relabel.status }
    ];
});

// ─── Then ────────────────────────────────────────────────────────────────────

Then("the exchange answers 200 for the tenant, and the key's resolution is cached", async function () {
    assert.ok(exchange, 'No exchange in this scenario');
    assert.strictEqual(exchange.status, 200, JSON.stringify(exchange.body));
    const claims = (exchange.body as { claims?: { tenant_id?: string; key_id?: string } }).claims;
    assert.deepStrictEqual([claims?.tenant_id, claims?.key_id], [theOwner().tenantId, idOf(theKey())]);
    assert.ok(await cached(), 'The key was not cached by the exchange');
});

Then("the revocation answered 204 and the key's cached resolution is gone", async function () {
    assert.strictEqual(revocation?.status, 204, JSON.stringify(revocation?.body));
    assert.strictEqual(await cached(), undefined);
});

Then('the gateway refuses the key on its next request with 401', async function (this: BddWorldInterface) {
    const next = await exchangeKey(this);
    assert.strictEqual(next.status, 401, JSON.stringify(next.body));
});

Then("api_key.revoked was emitted with the key's id, type, last four characters and the Owner as actor", async function () {
    const { tenantId, userId } = theOwner();
    const rows = await fixturesPrisma.eventOutbox.findMany({ where: { tenantId, eventType: 'api_key.revoked' } });
    assert.strictEqual(rows.length, 1, `api_key.revoked rows: ${rows.length}`);
    const envelope = rows[0]!.payload as { tenant?: { tenant_id?: string }; properties?: Record<string, unknown> };
    assert.strictEqual(envelope.tenant?.tenant_id, tenantId);
    assert.deepStrictEqual(envelope.properties, {
        key_id: idOf(theKey()),
        key_type: 'secret',
        key_prefix: rawKeyOf(theKey()).slice(-4),
        actor: `user:${userId}`
    });
});

Then("the key's row is still there with revoked_at, the Owner as revoked_by and the reason", async function () {
    const row = await fixturesPrisma.apiKey.findUniqueOrThrow({ where: { id: idOf(theKey()) } });
    assert.ok(row.revokedAt, 'revoked_at is not set');
    assert.deepStrictEqual([row.revokedBy, row.revocationReason, row.deletedAt], [theOwner().userId, 'leaked in a public repo', null]);
});

Then('the audit log holds api_key.revoked by the Owner with the reason', async function () {
    const { tenantId, userId } = theOwner();
    const rows = await fixturesPrisma.auditLog.findMany({ where: { tenantId, action: 'api_key.revoked' } });
    assert.deepStrictEqual(
        rows.map((row) => [row.actor, row.targetId, row.reason]),
        [[`user:${userId}`, idOf(theKey()), 'leaked in a public repo']]
    );
});

Then('each attempt is refused with 409', function () {
    assert.deepStrictEqual(attempts, [
        { action: 'revoke', status: 409 },
        { action: 'rotate', status: 409 },
        { action: 'relabel', status: 409 }
    ]);
});

Then('the key is still revoked, unchanged, and the gateway still refuses it', async function (this: BddWorldInterface) {
    const row = await fixturesPrisma.apiKey.findUniqueOrThrow({ where: { id: idOf(theKey()) } });
    assert.deepStrictEqual(
        [row.revokedAt?.toISOString(), row.label, row.revocationReason, row.keyHash],
        [revokedAt?.toISOString(), 'Backend', 'leaked in a public repo', createHash('sha256').update(rawKeyOf(theKey()), 'utf8').digest('hex')]
    );
    assert.strictEqual((await exchangeKey(this)).status, 401);
});
