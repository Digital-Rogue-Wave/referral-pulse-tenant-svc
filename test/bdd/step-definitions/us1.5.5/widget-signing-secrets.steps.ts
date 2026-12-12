/**
 * US1.5.5 — the Owner reads and rotates the widget signing secrets, each with its kid. Reuses US1.4.1's fresh tenant
 * and signed-in Owner (its cleanup and its "Keto no longer holds api_keys:manage" step); the tenant's first secret is
 * minted by the app's own vault, as signup does. Event Ingestion reads with its service token.
 */

import { Given, Then, When } from '@cucumber/cucumber';
import assert from 'assert';
import type { Response } from 'supertest';
import { ulid } from 'ulid';

import { WidgetSecretVault } from '../../../../src/features/tenant/widget-secret.vault';
import { getTestApp } from '../../support/app.bootstrap';
import { fixturesPrisma } from '../../support/db.fixtures';
import { makeServiceToken } from '../../support/jwt.helper';
import type { BddWorldInterface } from '../../support/world';
import { theOwner } from '../us1.4.1/create-api-keys.steps';

const WIDGET_SECRET = '/api/v1/tenant/widget-secret';
const SEVEN_DAYS_MS = 7 * 24 * 3_600_000;
const KID = /^[0-9a-f]{16}$/;
const HEX_SECRET = /^[0-9a-f]{64}$/;

interface Secret {
    kid: string;
    secret: string;
    created_at: string;
    expires_at: string | null;
}

let answers: Response[] = [];
let storedBefore = '';
let rotated: Response | null = null;

const secretsOf = (response: Response | undefined): Secret[] => (response?.body as { secrets: Secret[] }).secrets;
const lastAnswer = (): Response | undefined => answers[answers.length - 1];
const kidsOf = (secrets: Secret[]): string[] => secrets.map(({ kid }) => kid);

async function storedColumn(): Promise<string> {
    const row = await fixturesPrisma.tenant.findUniqueOrThrow({ where: { id: theOwner().tenantId }, select: { widgetSigningSecrets: true } });
    return JSON.stringify(row.widgetSigningSecrets);
}

async function serviceRead(world: BddWorldInterface): Promise<Secret[]> {
    const response = await world
        .agent()
        .get(`/api/v1/internal/tenants/${theOwner().tenantId}/widget-token-secret`)
        .set('Authorization', `Bearer ${makeServiceToken('ingestion-svc')}`);
    assert.strictEqual(response.status, 200, JSON.stringify(response.body));
    return secretsOf(response);
}

function call(world: BddWorldInterface, method: 'get' | 'post', token: string | null): Promise<Response> {
    if (method === 'get') {
        const read = world.agent().get(WIDGET_SECRET);
        return token ? read.set('Authorization', `Bearer ${token}`) : read;
    }
    const rotate = world.agent().post(`${WIDGET_SECRET}/rotate`).set('Idempotency-Key', `us155-${ulid()}`);
    return token ? rotate.set('Authorization', `Bearer ${token}`) : rotate;
}

function assertShownInFull(response: Response | undefined, count: number): void {
    assert.strictEqual(response?.status, 200, JSON.stringify(response?.body));
    const secrets = secretsOf(response);
    assert.strictEqual(secrets.length, count, JSON.stringify(kidsOf(secrets)));
    for (const { kid, secret } of secrets) {
        assert.match(kid, KID);
        assert.match(secret, HEX_SECRET);
    }
    assert.strictEqual(secrets[0]!.expires_at, null, 'The newest secret has an end');
}

/** The rotation's answer: the new kid first, the previous one second. */
function rotation(): Secret[] {
    assert.ok(rotated, 'No successful rotation in this scenario');
    return secretsOf(rotated);
}

// ─── Given / When ────────────────────────────────────────────────────────────

Given('the tenant holds the widget signing secret signup mints', async function () {
    const vault = getTestApp().get(WidgetSecretVault);
    await fixturesPrisma.tenant.update({
        where: { id: theOwner().tenantId },
        data: { widgetSigningSecrets: vault.toColumn([vault.mint(new Date()).stored]) }
    });
    answers = [];
    storedBefore = '';
    rotated = null;
});

When('the Owner reads the widget signing secrets', async function (this: BddWorldInterface) {
    answers.push(await call(this, 'get', theOwner().token));
});

When('the Owner rotates the widget signing secrets', async function (this: BddWorldInterface) {
    storedBefore = await storedColumn();
    const answer = await call(this, 'post', theOwner().token);
    answers.push(answer);
    if (answer.status === 200) {
        rotated = answer;
    }
});

When('a caller without a token reads and rotates the widget signing secrets', async function (this: BddWorldInterface) {
    answers.push(await call(this, 'get', null), await call(this, 'post', null));
});

When('those 7 days have passed', async function () {
    // Both entries a little over 7 days older: the previous one's end is the newest's created_at + 7 days.
    const row = await fixturesPrisma.tenant.findUniqueOrThrow({ where: { id: theOwner().tenantId }, select: { widgetSigningSecrets: true } });
    const aged = (row.widgetSigningSecrets as { kid: string; secret_encrypted: string; created_at: string }[]).map((entry) => ({
        ...entry,
        created_at: new Date(Date.parse(entry.created_at) - SEVEN_DAYS_MS - 1_000).toISOString()
    }));
    await fixturesPrisma.tenant.update({ where: { id: theOwner().tenantId }, data: { widgetSigningSecrets: aged } });
});

// ─── Then ────────────────────────────────────────────────────────────────────

Then('the read answers 200 with 1 secret in full, with its kid', function () {
    assertShownInFull(lastAnswer(), 1);
});

Then('the rotation answers 200 with 2 secrets in full, each with its kid', function () {
    assertShownInFull(lastAnswer(), 2);
    const [read, rotated] = answers.map(secretsOf);
    assert.deepStrictEqual(rotated![1], { ...read![0]!, expires_at: rotated![1]!.expires_at }, 'The previous secret is not the one read before');
});

Then('both are refused with 403 and the secrets are unchanged', async function () {
    const [read, rotate] = answers.slice(-2);
    assert.deepStrictEqual([read?.status, rotate?.status], [403, 403], JSON.stringify([read?.body, rotate?.body]));
    assert.strictEqual(await storedColumn(), storedBefore, 'The refused rotation changed the secrets');
});

Then('neither is allowed without a token: 401', function () {
    assert.deepStrictEqual(
        answers.slice(-2).map((answer) => answer.status),
        [401, 401]
    );
});

Then(
    'Event Ingestion is given the new kid and the previous one, the previous one until 7 days after the rotation',
    async function (this: BddWorldInterface) {
        const [newest, previous] = rotation();
        const given = await serviceRead(this);
        assert.deepStrictEqual(given, rotation(), 'Event Ingestion is given something else than the Owner sees');
        assert.strictEqual(Date.parse(previous!.expires_at!) - Date.parse(newest!.created_at), SEVEN_DAYS_MS);
    }
);

Then('Event Ingestion is given only the new kid', async function (this: BddWorldInterface) {
    const given = await serviceRead(this);
    assert.deepStrictEqual(kidsOf(given), [rotation()[0]!.kid]);
});

Then("the Owner's read shows only the new kid", async function (this: BddWorldInterface) {
    const read = await call(this, 'get', theOwner().token);
    assert.strictEqual(read.status, 200, JSON.stringify(read.body));
    assert.deepStrictEqual(kidsOf(secretsOf(read)), [rotation()[0]!.kid]);
});

Then('the audit log holds one {string} row by the Owner', async function (action: string) {
    const rows = await fixturesPrisma.auditLog.findMany({ where: { tenantId: theOwner().tenantId, action } });
    assert.deepStrictEqual(
        rows.map((row) => row.actor),
        [`user:${theOwner().userId}`]
    );
});

Then("tenant.widget_secret_rotated is queued with the new kid and the previous one's end, without a secret", async function () {
    const rows = await fixturesPrisma.eventOutbox.findMany({ where: { tenantId: theOwner().tenantId, eventType: 'tenant.widget_secret_rotated' } });
    assert.strictEqual(rows.length, 1, `tenant.widget_secret_rotated rows: ${rows.length}`);
    const [newest, previous] = rotation();
    const properties = (rows[0]!.payload as { properties: Record<string, unknown> }).properties;
    assert.deepStrictEqual(
        [properties['kid'], Date.parse(properties['previous_valid_until'] as string)],
        [newest!.kid, Date.parse(previous!.expires_at!)]
    );
    const payload = JSON.stringify(rows[0]!.payload);
    assert.ok(!payload.includes(newest!.secret) && !payload.includes(previous!.secret), 'A secret is in the event');
});

// ─── US1.7.8 ─────────────────────────────────────────────────────────────────

Then('that rotation is refused with 409 until the previous secret ends, and the secrets are unchanged', async function () {
    const refusal = lastAnswer();
    assert.strictEqual(refusal?.status, 409, JSON.stringify(refusal?.body));
    const { error } = refusal.body as { error: { code: string; retry_after?: string } };
    assert.strictEqual(error.code, 'widget_secret_rotation_in_progress');
    assert.strictEqual(Date.parse(error.retry_after ?? ''), Date.parse(rotation()[1]!.expires_at!));
    assert.strictEqual(await storedColumn(), storedBefore);
});

Then('the rotation is accepted', function () {
    assert.strictEqual(lastAnswer()?.status, 200, JSON.stringify(lastAnswer()?.body));
});
