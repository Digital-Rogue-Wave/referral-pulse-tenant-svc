/**
 * The audit sink (US1.9.1 F1; US1.1.3 AC3): audit.logged records from the other services into audit_log.
 * Each scenario uses a fresh tenant id; its audit rows are purged afterwards.
 */

import { After, Before, Then, When } from '@cucumber/cucumber';
import assert from 'assert';
import { ulid } from 'ulid';

import { AuditSinkConsumer } from '../../../../src/features/audit-log/audit-sink.consumer';
import { getTestApp } from '../../support/app.bootstrap';
import { fixturesPrisma, purgeAuditRows } from '../../support/db.fixtures';

let tenantId = ulid();
let lastMessage: { MessageId: string; Body: string } | null = null;
let lastAuditId: string | null = null;

Before({ tags: '@audit-sink' }, function () {
    tenantId = ulid();
    lastMessage = null;
    lastAuditId = null;
});

After({ tags: '@audit-sink' }, async function () {
    await purgeAuditRows([tenantId]);
});

async function deliver(eventType: string, payload: Record<string, unknown>): Promise<void> {
    // The platform envelope the sending service's SQS producer wraps the record in.
    const envelope = {
        messageId: ulid(),
        eventType,
        version: '1.0',
        timestamp: new Date().toISOString(),
        source: 'campaign-service',
        tenantId,
        correlationId: ulid(),
        payload,
        metadata: { userId: 'system', traceId: ulid() }
    };
    lastMessage = { MessageId: envelope.messageId, Body: JSON.stringify(envelope) };
    await getTestApp().get(AuditSinkConsumer).handle(lastMessage);
}

When(
    /^campaign-service sends an audit\.logged record of "([a-z.]+)" by "([^"]+)" from ceiling (\d+) to (\d+)$/,
    async function (action: string, actor: string, before: string, after: string) {
        lastAuditId = ulid();
        await deliver('audit.logged', {
            audit_id: lastAuditId,
            tenant_id: tenantId,
            actor,
            action,
            object_type: 'program',
            object_id: ulid(),
            reason: null,
            before: { annualPayoutCeiling: Number(before) },
            after: { annualPayoutCeiling: Number(after) },
            ip_hash: null,
            request_id: 'req-bdd',
            logged_at: new Date().toISOString()
        });
    }
);

When('the same record is delivered again', async function () {
    assert.ok(lastMessage, 'No record was delivered');
    await getTestApp().get(AuditSinkConsumer).handle(lastMessage);
});

When('a service sends a catch-all audit.event', async function () {
    await deliver('audit.event', { eventType: 'campaign.created', tenantId });
});

Then(
    /^audit_log holds exactly one entry for that record, by "([^"]+)", with before ceiling (\d+) and after (\d+)$/,
    async function (actor: string, before: string, after: string) {
        const rows = await fixturesPrisma.auditLog.findMany({ where: { tenantId } });
        assert.strictEqual(rows.length, 1, `Expected one audit entry, found ${rows.length}`);
        assert.deepStrictEqual(
            {
                id: rows[0]!.id,
                actor: rows[0]!.actor,
                action: rows[0]!.action,
                targetType: rows[0]!.targetType,
                before: rows[0]!.before,
                after: rows[0]!.after
            },
            {
                id: lastAuditId,
                actor,
                action: 'program.updated',
                targetType: 'program',
                before: { annualPayoutCeiling: Number(before) },
                after: { annualPayoutCeiling: Number(after) }
            }
        );
    }
);

Then('audit_log holds no entry for that tenant', async function () {
    assert.strictEqual(await fixturesPrisma.auditLog.count({ where: { tenantId } }), 0);
});
