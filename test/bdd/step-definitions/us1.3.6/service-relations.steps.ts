/**
 * US1.3.6 — narrow service relations. A fresh tenant per scenario and a Hydra client-credentials token of a named
 * service; the stand-in Keto holds only the tuples a step gives that service. The audit records reach the real
 * AuditSinkConsumer in exactly the shape campaign-service sends them. Tenant and audit rows are deleted afterwards.
 */

import { After, Before, DataTable, Given, Then, When } from '@cucumber/cucumber';
import assert from 'assert';
import { ulid } from 'ulid';

import { AuthorizationService } from '../../../../src/common/auth/authz/authorization.service';
import { ServiceCapability, tenantGrantTuples } from '../../../../src/common/auth/authz/keto-tuples';
import { RedisService } from '../../../../src/common/redis/redis.service';
import { AuditSinkConsumer } from '../../../../src/features/audit-log/audit-sink.consumer';
import { getTestApp } from '../../support/app.bootstrap';
import { cleanupTenant, createActiveTenant, fixturesPrisma, purgeAuditRows } from '../../support/db.fixtures';
import { makeServiceToken } from '../../support/jwt.helper';
import { addKetoTuples, clearKetoTuples, ketoChecksFor, setKetoTuples } from '../../support/nock.setup';
import type { BddWorldInterface } from '../../support/world';

interface Scene {
    tenantId: string;
    clientId: string;
    token: string;
    variantId: string;
    operatorId: string;
}

let scene: Scene | null = null;
/** How many Keto checks the service had before the step under test. */
let checksBefore = 0;

const CAPABILITIES = [ServiceCapability.TENANT_STATUS_READ, ServiceCapability.TENANT_ENTITLEMENTS_READ];

/** The capability decisions are cached 45 s (DB §3 keto:decision): each scenario starts from Keto's own answer. */
async function forgetCapabilityDecisions(clientId: string): Promise<void> {
    const redis = getTestApp().get(RedisService);
    for (const capability of CAPABILITIES) {
        await redis.del(`keto:decision:service:${clientId}:call:services:${capability}`, false);
    }
}

Before({ tags: '@service-relations' }, async function () {
    for (const clientId of ['payout-worker', 'ai-optimizer']) {
        await forgetCapabilityDecisions(clientId);
    }
});

After({ tags: '@service-relations' }, async function () {
    // The client ids are shared with other features: give them back Keto's default answer and no cached decision.
    for (const clientId of ['payout-worker', 'ai-optimizer']) {
        clearKetoTuples(`service:${clientId}`);
        await forgetCapabilityDecisions(clientId);
    }
    if (scene) {
        await purgeAuditRows([scene.tenantId]);
        await cleanupTenant(scene.tenantId);
    }
    scene = null;
    checksBefore = 0;
});

function theScene(): Scene {
    assert.ok(scene, 'No tenant and service in this scenario');
    return scene;
}

const subject = (): string => `service:${theScene().clientId}`;

async function deliver(record: Record<string, unknown>): Promise<void> {
    const { tenantId } = theScene();
    const envelope = {
        messageId: ulid(),
        eventType: 'audit.logged',
        version: '1.0',
        timestamp: new Date().toISOString(),
        source: 'campaign-service',
        tenantId,
        correlationId: ulid(),
        payload: {
            audit_id: ulid(),
            tenant_id: tenantId,
            object_type: 'variant',
            object_id: theScene().variantId,
            ip_hash: null,
            request_id: `req-${ulid()}`,
            logged_at: new Date().toISOString(),
            ...record
        },
        metadata: { userId: 'system', traceId: ulid() }
    };
    await getTestApp()
        .get(AuditSinkConsumer)
        .handle({ MessageId: envelope.messageId, Body: JSON.stringify(envelope) });
}

// ─── Given / When ────────────────────────────────────────────────────────────

Given('a fresh tenant, and the client-credentials token of {string}', async function (clientId: string) {
    const tenantId = ulid();
    await createActiveTenant(tenantId);
    scene = { tenantId, clientId, token: makeServiceToken(clientId), variantId: ulid(), operatorId: ulid() };
});

Given('Keto holds for service:payout-worker only the tenant_status.read capability and payouts:confirm on that tenant', function () {
    setKetoTuples(subject(), ServiceCapability.TENANT_STATUS_READ, ['services:call']);
    addKetoTuples(subject(), theScene().tenantId, ['payouts:confirm']);
});

Given('Keto holds for service:payout-worker only payouts:confirm on that tenant', function () {
    setKetoTuples(subject(), theScene().tenantId, ['payouts:confirm']);
});

When(/^the service reads the tenant's (status|entitlements)$/, async function (this: BddWorldInterface, what: string) {
    checksBefore = ketoChecksFor(subject()).length;
    this.response = await this.agent()
        .get(`/api/v1/internal/tenants/${theScene().tenantId}/${what}`)
        .set('Authorization', `Bearer ${theScene().token}`);
});

When("the service lists the tenant's users", async function (this: BddWorldInterface) {
    this.response = await this.agent()
        .get('/api/v1/users')
        .set('Authorization', `Bearer ${theScene().token}`)
        .set('x-tenant-id', theScene().tenantId);
});

When('tenant-service checks payouts:confirm for service:payout-worker on the tenant twice', async function (this: BddWorldInterface) {
    checksBefore = ketoChecksFor(subject()).length;
    const authorization = getTestApp().get(AuthorizationService);
    const answers = [
        await authorization.serviceHasPermission('payout-worker', theScene().tenantId, 'payouts:confirm'),
        await authorization.serviceHasPermission('payout-worker', theScene().tenantId, 'payouts:confirm')
    ];
    (this as unknown as { answers: boolean[] }).answers = answers;
});

When(
    /^campaign-service sends the audit record of service:ai-optimizer changing a variant's reward from (\d+) to (\d+) under recommendation "([^"]+)"$/,
    async function (from: string, to: string, recommendationId: string) {
        await deliver({
            actor: 'service:ai-optimizer',
            action: 'variant.updated',
            reason: `recommendation ${recommendationId}`,
            before: { participantReward: { value: Number(from) } },
            after: { participantReward: { value: Number(to) }, config_version: 2, recommendation_id: recommendationId }
        });
    }
);

When(
    /^campaign-service sends the audit record of an operator changing that variant's reward back from (\d+) to (\d+)$/,
    async function (from: string, to: string) {
        await deliver({
            actor: `user:${theScene().operatorId}`,
            action: 'variant.updated',
            reason: null,
            before: { participantReward: { value: Number(from) } },
            after: { participantReward: { value: Number(to) }, config_version: 3 }
        });
    }
);

// ─── Then ────────────────────────────────────────────────────────────────────

Then('Keto was asked about subject {string} for that call', function (expected: string) {
    assert.strictEqual(expected, subject());
    const asked = ketoChecksFor(subject()).slice(checksBefore);
    assert.deepStrictEqual(
        asked.map(({ namespace, object, relation }) => `${namespace}:${object}#${relation}`),
        [`services:${ServiceCapability.TENANT_STATUS_READ}#call`]
    );
});

Then('Keto answered both checks itself, allowed', function (this: BddWorldInterface) {
    assert.deepStrictEqual((this as unknown as { answers: boolean[] }).answers, [true, true]);
    const asked = ketoChecksFor(subject()).slice(checksBefore);
    assert.deepStrictEqual(
        asked.map(({ namespace, object, relation }) => `${namespace}:${object}#${relation}`),
        [`payouts:${theScene().tenantId}#confirm`, `payouts:${theScene().tenantId}#confirm`]
    );
});

Then('the relations tenant-service writes for services on a tenant are exactly', function (table: DataTable) {
    const { tenantId } = theScene();
    const written = tenantGrantTuples(tenantId)
        .filter((tuple) => (tuple as { subject_id?: string }).subject_id?.startsWith('service:'))
        .map((tuple) => `${tuple.namespace}:${tuple.object}#${tuple.relation}@${(tuple as { subject_id: string }).subject_id}`)
        .sort();
    const expected = table
        .hashes()
        .map((row) => row['tuple']!.replace('<tenant>', tenantId))
        .sort();
    assert.deepStrictEqual(written, expected);
});

Then("the tenant's audit log holds, for that variant", async function (table: DataTable) {
    const { tenantId, variantId, operatorId } = theScene();
    const rows = await fixturesPrisma.auditLog.findMany({ where: { tenantId, targetId: variantId }, orderBy: { occurredAt: 'asc' } });
    assert.deepStrictEqual(
        rows.map((row) => ({ actor: row.actor, action: row.action, reason: row.reason, before: row.before, after: row.after })),
        table.hashes().map((row) => ({
            actor: row['actor']!.replace('<operator>', operatorId),
            action: row['action'],
            reason: row['reason'] || null,
            before: JSON.parse(row['before']!),
            after: JSON.parse(row['after']!)
        }))
    );
});
