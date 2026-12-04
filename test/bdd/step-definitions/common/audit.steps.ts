/**
 * The audit trail (US1.9.1). Reuses the signed-up company of `billing-plan.steps.ts` (same Before/After
 * clean-up, which purges its audit rows the opted-in way). Actions go through the real HTTP stack; the
 * append-only trigger is exercised straight on the database, as any code path or mistake would hit it.
 */

import { Given, Then, When } from '@cucumber/cucumber';
import assert from 'assert';
import { ulid } from 'ulid';

import { ALL_PERMISSIONS } from '../../../../src/common/auth/authz/permission-catalog';
import { AuditSinkConsumer } from '../../../../src/features/audit-log/audit-sink.consumer';
import { REDACTED } from '../../../../src/features/audit-log/audit-logged';
import { getTestApp } from '../../support/app.bootstrap';
import { denyKetoFor } from '../../support/nock.setup';
import { fixturesPrisma, purgeAuditRows } from '../../support/db.fixtures';
import { makeActiveUserToken } from '../../support/jwt.helper';
import type { BddWorldInterface } from '../../support/world';
import { theCompany } from './billing-plan.steps';

const PROBE_ACTION = 'bdd.audit_probe';
let probeId = '';

async function rowsOf(action: string) {
    return fixturesPrisma.auditLog.findMany({ where: { tenantId: theCompany().tenantId, action } });
}

async function oneRowOf(action: string) {
    const rows = await rowsOf(action);
    assert.strictEqual(rows.length, 1, `Expected one ${action} audit row, found ${rows.length}`);
    return rows[0]!;
}

/** campaign-service's `audit.logged` (Event Model §5.12), as its SQS producer wraps it, handed to the real sink. */
async function sinkDelivers(action: string, after: Record<string, unknown>): Promise<void> {
    const { tenantId } = theCompany();
    const record = {
        audit_id: ulid(),
        tenant_id: tenantId,
        actor: 'service:campaign-service',
        action,
        object_type: action.split('.')[0],
        object_id: ulid(),
        reason: null,
        before: null,
        after,
        ip_hash: null,
        request_id: 'req-bdd-sink',
        logged_at: new Date().toISOString()
    };
    const envelope = {
        messageId: ulid(),
        eventType: 'audit.logged',
        version: '1.0',
        timestamp: record.logged_at,
        source: 'campaign-service',
        tenantId,
        payload: record
    };
    await getTestApp()
        .get(AuditSinkConsumer)
        .handle({ MessageId: envelope.messageId, Body: JSON.stringify(envelope) });
}

async function auditLoggedFor(action: string) {
    const row = await oneRowOf(action);
    const outbox = await fixturesPrisma.eventOutbox.findMany({ where: { tenantId: theCompany().tenantId, eventType: 'audit.logged' } });
    return { row, announced: outbox.filter((o) => JSON.stringify(o.payload).includes(row.id)) };
}

async function refusal(attempt: () => Promise<unknown>): Promise<string> {
    try {
        await attempt();
    } catch (error) {
        return error instanceof Error ? error.message : String(error);
    }
    return 'not refused';
}

// ─── Given ───────────────────────────────────────────────────────────────────

Given('I am a member of that billing company without tenant:settings', function (this: BddWorldInterface) {
    const perms = ALL_PERMISSIONS.filter((p) => p !== 'tenant:settings');
    // `tenant:settings` is live-checked (v5.2 §4), so Keto must deny it too, not only the snapshot.
    const userId = `user-bdd-no-tenants-write-${ulid()}`;
    denyKetoFor(`user:${userId}`);
    this.currentToken = makeActiveUserToken(theCompany().tenantId, userId, [...perms]);
});

Given('that company has an audit row', async function () {
    probeId = ulid();
    await fixturesPrisma.auditLog.create({
        data: {
            id: probeId,
            tenantId: theCompany().tenantId,
            actor: 'service:tenant-svc',
            action: PROBE_ACTION,
            reason: 'original',
            occurredAt: new Date()
        }
    });
});

// ─── When ────────────────────────────────────────────────────────────────────

When("that company's audit rows are purged the way the retention sweeper does", async function () {
    await purgeAuditRows([theCompany().tenantId]);
});

When('campaign-service sends that company an audit.logged record of {string}', async function (action: string) {
    await sinkDelivers(action, { annualPayoutCeiling: 250000 });
});

When(
    'campaign-service sends that company an audit.logged record of {string} whose after holds the signing secret {string}',
    async function (action: string, secret: string) {
        await sinkDelivers(action, {
            signing_secret: secret,
            secret_rotated_at: '2026-12-04T00:00:00.000Z',
            key_prefix: 'whsec_bd',
            provider: 'stripe'
        });
    }
);

// ─── Then ────────────────────────────────────────────────────────────────────

Then("that company's {string} audit row is by the Owner, written {string} and their id", async function (action: string, prefix: string) {
    assert.strictEqual((await oneRowOf(action)).actor, `${prefix}${theCompany().ownerUserId}`);
});

Then("that company's {string} audit row is by {string}", async function (action: string, actor: string) {
    assert.strictEqual((await oneRowOf(action)).actor, actor);
});

Then(
    "that company's {string} audit row keeps the rotation time and key prefix but reads {string} for the signing secret",
    async function (action: string, redacted: string) {
        assert.strictEqual(redacted, REDACTED);
        const after = (await oneRowOf(action)).after;
        assert.deepStrictEqual(after, {
            signing_secret: REDACTED,
            secret_rotated_at: '2026-12-04T00:00:00.000Z',
            key_prefix: 'whsec_bd',
            provider: 'stripe'
        });
        assert.ok(!JSON.stringify(after).includes('whsec_bdd_live_value'), 'the secret reached the audit log');
    }
);

Then(
    "the outbox holds one audit.logged for that company's {string} audit row, with the Event Model fields",
    async function (this: BddWorldInterface, action: string) {
        const { row, announced } = await auditLoggedFor(action);
        assert.strictEqual(announced.length, 1, `Expected one audit.logged for ${row.id}, found ${announced.length}`);
        const envelope = announced[0]!.payload as { object: { object_type: string; object_id: string }; properties: Record<string, unknown> };
        assert.deepStrictEqual(envelope.object, { object_type: 'audit_log', object_id: row.id });
        const p = envelope.properties;
        assert.deepStrictEqual(
            {
                audit_id: p['audit_id'],
                actor: p['actor'],
                action: p['action'],
                object_type: p['object_type'],
                object_id: p['object_id'],
                request_id: p['request_id']
            },
            {
                audit_id: row.id,
                actor: row.actor,
                action: row.action,
                object_type: row.targetType,
                object_id: row.targetId,
                request_id: this.response?.headers['x-request-id']
            }
        );
        for (const field of ['reason', 'before', 'after', 'ip_hash', 'logged_at']) {
            assert.ok(field in p, `audit.logged lacks ${field}`);
        }
    }
);

Then("the outbox holds no audit.logged for that company's {string} audit row", async function (action: string) {
    assert.strictEqual((await auditLoggedFor(action)).announced.length, 0);
});

Then('that company has {int} {string} audit row(s)', async function (count: number, action: string) {
    assert.strictEqual((await rowsOf(action)).length, count);
});

Then(
    "that row is by the Owner, from currency {string} to {string}, with the response's request id",
    async function (this: BddWorldInterface, from: string, to: string) {
        const [row] = await rowsOf('tenant_setting.updated');
        assert.strictEqual(row!.actor, `user:${theCompany().ownerUserId}`);
        assert.deepStrictEqual(row!.before, { currencyCode: from });
        assert.deepStrictEqual(row!.after, { currencyCode: to });
        const requestId = this.response?.headers['x-request-id'] as string | undefined;
        assert.ok(requestId, 'the response carries no X-Request-Id');
        assert.strictEqual(row!.requestId, requestId);
    }
);

Then('updating that audit row is refused as append-only', async function () {
    const message = await refusal(() => fixturesPrisma.auditLog.update({ where: { id: probeId }, data: { reason: 'tampered' } }));
    assert.match(message, /audit_log is append-only: UPDATE refused/);
});

Then('deleting that audit row is refused as append-only', async function () {
    const message = await refusal(() => fixturesPrisma.auditLog.delete({ where: { id: probeId } }));
    assert.match(message, /audit_log is append-only: DELETE refused/);
});

Then('that audit row is unchanged', async function () {
    const row = await fixturesPrisma.auditLog.findUniqueOrThrow({ where: { id: probeId } });
    assert.strictEqual(row.reason, 'original');
});
