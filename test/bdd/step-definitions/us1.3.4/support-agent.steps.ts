/**
 * US1.3.4 — the Support Agent's writes. A fresh tenant with one Support Agent, signed in through the real exchange with
 * the support role's tuples in the stand-in Keto; the audit records reach the real AuditSinkConsumer in the shape
 * reward-service and workflow-service send them. Tenant, member and audit rows are deleted afterwards.
 */

import { After, DataTable, Given, Then, When } from '@cucumber/cucumber';
import assert from 'assert';
import * as jwt from 'jsonwebtoken';
import { ulid } from 'ulid';

import { AuthorizationService } from '../../../../src/common/auth/authz/authorization.service';
import { LIVE_CHECK_PERMISSIONS, ROLE_GRANTS, type Permission } from '../../../../src/common/auth/authz/permission-catalog';
import { RoleEnum } from '../../../../src/common/enums/role.enum';
import { AuditSinkConsumer } from '../../../../src/features/audit-log/audit-sink.consumer';
import { getTestApp } from '../../support/app.bootstrap';
import { cleanupTenant, createActiveTenant, ensureMember, fixturesPrisma, purgeAuditRows } from '../../support/db.fixtures';
import { makeHydraUserToken } from '../../support/jwt.helper';
import { ketoChecksFor, setKetoTuples } from '../../support/nock.setup';
import type { BddWorldInterface } from '../../support/world';

const SUPPORT_WRITES: readonly Permission[] = ['rewards:adjust', 'rewards:resend_email', 'participants:note'];

interface SupportAgent {
    tenantId: string;
    userId: string;
    token: string;
    noteId: string | null;
}

let agent: SupportAgent | null = null;

After({ tags: '@support-agent' }, async function () {
    if (agent) {
        await purgeAuditRows([agent.tenantId]);
        await fixturesPrisma.userRole.deleteMany({ where: { userId: agent.userId } });
        await fixturesPrisma.user.deleteMany({ where: { tenantId: agent.tenantId } });
        await cleanupTenant(agent.tenantId);
    }
    agent = null;
});

function theAgent(): SupportAgent {
    assert.ok(agent, 'No Support Agent signed in in this scenario');
    return agent;
}

const perms = (): string[] => (jwt.decode(theAgent().token) as { perms?: string[] }).perms ?? [];
const authorization = (): AuthorizationService => getTestApp().get(AuthorizationService);

/** One audit.logged record in the platform envelope the sending service's SQS producer wraps it in. */
async function deliver(source: string, record: Record<string, unknown>): Promise<void> {
    const { tenantId } = theAgent();
    const envelope = {
        messageId: ulid(),
        eventType: 'audit.logged',
        version: '1.0',
        timestamp: new Date().toISOString(),
        source,
        tenantId,
        correlationId: ulid(),
        payload: {
            audit_id: ulid(),
            tenant_id: tenantId,
            actor: `user:${theAgent().userId}`,
            ip_hash: null,
            request_id: `req-${ulid()}`,
            logged_at: new Date().toISOString(),
            ...record
        },
        metadata: { userId: theAgent().userId, traceId: ulid() }
    };
    await getTestApp()
        .get(AuditSinkConsumer)
        .handle({ MessageId: envelope.messageId, Body: JSON.stringify(envelope) });
}

// ─── Given / When ────────────────────────────────────────────────────────────

Given("a Support Agent of a fresh tenant has signed in, Keto holding the support role's tuples for them", async function (this: BddWorldInterface) {
    const tenantId = ulid();
    const userId = ulid();
    const kratosIdentityId = `kratos-us134-${userId.toLowerCase()}`;
    await createActiveTenant(tenantId);
    await ensureMember({ tenantId, userId, kratosIdentityId, email: `us134-${userId.toLowerCase()}@acme.com`, role: RoleEnum.SUPPORT });
    setKetoTuples(`user:${userId}`, tenantId, ROLE_GRANTS[RoleEnum.SUPPORT]);

    const response = await this.agent()
        .get('/internal/validate-token')
        .set('X-Gateway-Secret', process.env['GATEWAY_SHARED_SECRET']!)
        .set('Authorization', `Bearer ${makeHydraUserToken(kratosIdentityId)}`);
    assert.strictEqual(response.status, 200, `Exchange failed: ${JSON.stringify(response.body)}`);
    const body = response.body as { token?: string; data?: { token?: string } };
    const token = body.token ?? body.data?.token;
    assert.ok(token, 'No internal JWT in the exchange response');
    agent = { tenantId, userId, token, noteId: null };
});

When('Keto no longer holds those three tuples for the Support Agent', function () {
    const { tenantId, userId } = theAgent();
    setKetoTuples(
        `user:${userId}`,
        tenantId,
        ROLE_GRANTS[RoleEnum.SUPPORT].filter((permission) => !SUPPORT_WRITES.includes(permission))
    );
});

When(
    /^reward-service sends the audit record of the Support Agent adjusting a reward from (\d+) to (\d+) ([A-Z]{3}) because "([^"]+)"$/,
    async function (from: string, to: string, currency: string, reason: string) {
        await deliver('reward-service', {
            action: 'reward.adjusted',
            object_type: 'reward',
            object_id: ulid(),
            reason,
            before: { amount: Number(from), currency },
            after: { amount: Number(to), currency }
        });
    }
);

When(
    /^reward-service sends the audit record of the Support Agent resending a reward's (\w+) email because "([^"]+)"$/,
    async function (email: string, reason: string) {
        await deliver('reward-service', {
            action: 'reward.email_resent',
            object_type: 'reward',
            object_id: ulid(),
            reason,
            before: { email, resends_today: 0 },
            after: { email, resends_today: 1 }
        });
    }
);

When(
    /^workflow-service sends the audit record of the Support Agent adding a note to a participant because "([^"]+)"$/,
    async function (reason: string) {
        theAgent().noteId = ulid();
        await deliver('workflow-service', {
            action: 'participant.note_added',
            object_type: 'participant',
            object_id: ulid(),
            reason,
            before: null,
            after: { note_id: theAgent().noteId }
        });
    }
);

// ─── Then ────────────────────────────────────────────────────────────────────

Then("the Support Agent's internal JWT carries exactly these permissions", function (table: DataTable) {
    assert.deepStrictEqual(
        [...perms()].sort(),
        table
            .hashes()
            .map((row) => row['permission'])
            .sort()
    );
});

Then('its only writes are rewards:adjust, rewards:resend_email and participants:note, each checked live', function () {
    const writes = perms().filter((permission) => !permission.endsWith(':read'));
    assert.deepStrictEqual([...writes].sort(), [...SUPPORT_WRITES].sort());
    for (const write of SUPPORT_WRITES) {
        assert.ok(LIVE_CHECK_PERMISSIONS.has(write), `${write} is not checked live`);
    }
});

Then('the Support Agent is refused rewards:adjust, rewards:resend_email and participants:note at once', async function () {
    const { tenantId, userId } = theAgent();
    for (const permission of SUPPORT_WRITES) {
        assert.strictEqual(await authorization().userHas(userId, tenantId, permission), false, `${permission} still allowed`);
    }
    // Each answer came from Keto itself, asked at the moment of use.
    const asked = ketoChecksFor(`user:${userId}`).map(({ namespace, relation }) => `${namespace}:${relation}`);
    assert.deepStrictEqual([...asked].sort(), [...SUPPORT_WRITES].sort());
});

Then('the Support Agent is refused each of these, in the JWT and live in Keto', async function (table: DataTable) {
    const { tenantId, userId } = theAgent();
    for (const { permission } of table.hashes() as { permission: Permission }[]) {
        assert.ok(!perms().includes(permission), `The JWT carries ${permission}`);
        assert.strictEqual(await authorization().userHas(userId, tenantId, permission), false, `Keto allows ${permission}`);
    }
});

Then('audit_log holds these entries by the Support Agent', async function (table: DataTable) {
    const { tenantId, userId, noteId } = theAgent();
    const json = (cell: string | undefined): unknown => (cell ? JSON.parse(cell.replace('<the note>', noteId ?? '')) : null);
    // Ordered by action: the three records can share one millisecond.
    const rows = await fixturesPrisma.auditLog.findMany({ where: { tenantId }, orderBy: { action: 'asc' } });
    assert.deepStrictEqual(
        rows.map((row) => ({
            actor: row.actor,
            action: row.action,
            targetType: row.targetType,
            reason: row.reason,
            before: row.before,
            after: row.after,
            hasRequestId: Boolean(row.requestId)
        })),
        [...table.hashes()]
            .sort((a, b) => a['action']!.localeCompare(b['action']!))
            .map((row) => ({
                actor: `user:${userId}`,
                action: row['action'],
                targetType: row['target_type'],
                reason: row['reason'],
                before: json(row['before']),
                after: json(row['after']),
                hasRequestId: true
            }))
    );
});
