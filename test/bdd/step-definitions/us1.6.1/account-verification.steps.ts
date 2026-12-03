/**
 * US1.6.1 — company verification as the account_verification workflow. Reuses the signed-up company and the session,
 * callback and Super Admin steps of `common/company-verification.steps.ts`. AC3 runs the real workflow with its real
 * activity on Temporal's time-skipping test server (one per suite, started on first use), so its 7-day timer elapses
 * in seconds while the activity writes to the suite's Postgres.
 */

import { AfterAll, Then, When } from '@cucumber/cucumber';
import { TestWorkflowEnvironment } from '@temporalio/testing';
import { Worker } from '@temporalio/worker';
import type { WorkflowHandle } from '@temporalio/client';
import assert from 'assert';

import { AccountVerificationActivities } from '../../../../src/features/verification/account-verification.activities';
import { AccountVerificationGateway } from '../../../../src/features/verification/account-verification.gateway';
import { decidedSignal } from '../../../../src/features/verification/workflows';
import { SERVICE_ACTOR } from '../../../../src/features/audit-log/audited-actions';
import { getTestApp } from '../../support/app.bootstrap';
import { fixturesPrisma } from '../../support/db.fixtures';
import { fakeAccountVerificationGateway } from '../../support/temporal.fake';
import { theCompany } from '../common/billing-plan.steps';
import { theVerificationId } from '../common/company-verification.steps';

const TASK_QUEUE = 'us161-account-verification';
const SLA_BREACHED = 'tenant_verification.sla_breached';
/** First use downloads the test server once and bundles the workflow. */
const TEMPORAL_START_TIMEOUT_MS = 180_000;
const ALERT_WAIT_MS = 20_000;

interface RunningTemporal {
    env: TestWorkflowEnvironment;
    worker: Worker;
    running: Promise<void>;
}

let temporal: RunningTemporal | null = null;
let workflow: WorkflowHandle | null = null;

async function startTemporal(): Promise<RunningTemporal> {
    if (temporal) {
        return temporal;
    }
    const env = await TestWorkflowEnvironment.createTimeSkipping();
    const activities = getTestApp().get(AccountVerificationActivities);
    const worker = await Worker.create({
        connection: env.nativeConnection,
        taskQueue: TASK_QUEUE,
        workflowsPath: require.resolve('../../../../src/features/verification/workflows'),
        activities: { reportSlaBreach: activities.reportSlaBreach.bind(activities) }
    });
    temporal = { env, worker, running: worker.run() };
    return temporal;
}

AfterAll(async function () {
    if (!temporal) {
        return;
    }
    temporal.worker.shutdown();
    await temporal.running;
    await temporal.env.teardown();
    temporal = null;
});

interface TenantVerifiedProperties {
    tenant_id: string;
    verification_status: string;
    previous_status: string;
    decided_by: string;
    decided_at: string;
}

async function announcements(): Promise<TenantVerifiedProperties[]> {
    const rows = await fixturesPrisma.eventOutbox.findMany({
        where: { tenantId: theCompany().tenantId, eventType: 'tenant.verified' },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }]
    });
    return rows.map((row) => (row.payload as unknown as { properties: TenantVerifiedProperties }).properties);
}

const alerts = () => fixturesPrisma.auditLog.findMany({ where: { tenantId: theCompany().tenantId, action: SLA_BREACHED } });

async function caseStatus(): Promise<string> {
    return (await fixturesPrisma.tenantVerification.findUniqueOrThrow({ where: { id: theVerificationId() }, select: { status: true } })).status;
}

function runningWorkflow(): WorkflowHandle {
    assert.ok(workflow, 'No account_verification workflow runs in this scenario');
    return workflow;
}

// ─── AC1: what the payout gate is told ───────────────────────────────────────

Then('nothing has told the payout gate yet, so it holds every batch of the company', async function () {
    const tenant = await fixturesPrisma.tenant.findUniqueOrThrow({ where: { id: theCompany().tenantId }, select: { verificationStatus: true } });
    assert.strictEqual(tenant.verificationStatus, 'unverified');
    // reward-service's gate 1 is fail-closed: with no tenant.verified there is no copy, and no copy is not verified.
    assert.deepStrictEqual(await announcements(), []);
});

Then('the payout gate is told {string}', async function (status: string) {
    const latest = (await announcements()).at(-1);
    assert.ok(latest, 'No tenant.verified was emitted');
    assert.deepStrictEqual([latest.tenant_id, latest.verification_status], [theCompany().tenantId, status]);
});

// ─── AC2: stored ids, an event per change ────────────────────────────────────

Then('no second account_verification workflow was started', function () {
    assert.deepStrictEqual(fakeAccountVerificationGateway.started, [{ tenantId: theCompany().tenantId, verificationId: theVerificationId() }]);
});

Then('tenant.verified was emitted once per change, in order: {string}', async function (chain: string) {
    const statuses = chain.split(' > ');
    const emitted = await announcements();
    assert.deepStrictEqual(
        emitted.map((e) => [e.previous_status, e.verification_status]),
        statuses.slice(1).map((to, i) => [statuses[i], to])
    );
    for (const event of emitted) {
        assert.strictEqual(event.tenant_id, theCompany().tenantId);
        assert.ok(event.decided_by, `No decided_by: ${JSON.stringify(event)}`);
        assert.ok(!Number.isNaN(Date.parse(event.decided_at)), `No decided_at: ${JSON.stringify(event)}`);
    }
});

// ─── AC3: the real workflow and its 7-day SLA ────────────────────────────────

When('the account_verification workflow runs for that case', { timeout: TEMPORAL_START_TIMEOUT_MS }, async function () {
    const { env } = await startTemporal();
    const verificationId = theVerificationId();
    workflow = await env.client.workflow.start('accountVerification', {
        taskQueue: TASK_QUEUE,
        workflowId: AccountVerificationGateway.workflowId(verificationId),
        args: [{ tenantId: theCompany().tenantId, verificationId }]
    });
});

When('the decision reaches the workflow', async function () {
    const status = await caseStatus();
    assert.ok(status === 'verified' || status === 'rejected', `The case is not decided: ${status}`);
    await runningWorkflow().signal(decidedSignal, { status });
});

When('7 days pass without a decision', { timeout: ALERT_WAIT_MS + 10_000 }, async function () {
    await (await startTemporal()).env.sleep('7 days');
    const deadline = Date.now() + ALERT_WAIT_MS;
    while ((await alerts()).length === 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 250));
    }
});

Then('the workflow ends {string}', async function (decision: string) {
    assert.strictEqual(await runningWorkflow().result(), decision);
});

Then('one {string} alert is audited, by the service, for that case only', async function (action: string) {
    const rows = await fixturesPrisma.auditLog.findMany({ where: { tenantId: theCompany().tenantId, action } });
    assert.deepStrictEqual(
        rows.map((row) => [row.actor, row.targetType, row.targetId]),
        [[SERVICE_ACTOR, 'tenant_verification', theVerificationId()]]
    );
});

Then('no second alert is audited', async function () {
    assert.strictEqual((await alerts()).length, 1);
});
