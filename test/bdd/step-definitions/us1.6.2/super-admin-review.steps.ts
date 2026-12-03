/**
 * US1.6.2 — the Super Admin's review. Reuses the signed-up company of `common/billing-plan.steps.ts` and the session,
 * callback and decision steps of `common/company-verification.steps.ts`.
 */

import { Then, When } from '@cucumber/cucumber';
import assert from 'assert';

import { fixturesPrisma } from '../../support/db.fixtures';
import { makePlatformToken } from '../../support/jwt.helper';
import { fakeAccountVerificationGateway } from '../../support/temporal.fake';
import type { BddWorldInterface } from '../../support/world';
import { theCompany } from '../common/billing-plan.steps';
import { theVerificationId } from '../common/company-verification.steps';

const DECIDED = ['verified', 'rejected'];

interface TenantVerifiedProperties {
    tenant_id: string;
    verification_status: string;
    decided_by: string;
    reason: string | null;
}

async function announcements(): Promise<TenantVerifiedProperties[]> {
    const rows = await fixturesPrisma.eventOutbox.findMany({
        where: { tenantId: theCompany().tenantId, eventType: 'tenant.verified' },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }]
    });
    return rows.map((row) => (row.payload as unknown as { properties: TenantVerifiedProperties }).properties);
}

When("a Super Admin opens that case's evidence", async function (this: BddWorldInterface) {
    this.response = await this.agent()
        .get(`/api/v1/admin/verifications/${theVerificationId()}`)
        .set('Authorization', `Bearer ${makePlatformToken()}`);
});

Then('the evidence read is audited by {string} for that case', async function (actor: string) {
    const rows = await fixturesPrisma.auditLog.findMany({
        where: { tenantId: theCompany().tenantId, action: 'tenant_verification.evidence_read' }
    });
    assert.deepStrictEqual(
        rows.map((row) => [row.actor, row.targetType, row.targetId]),
        [[actor, 'tenant_verification', theVerificationId()]]
    );
});

Then('the case is still under review, with no decision announced or audited', async function () {
    const row = await fixturesPrisma.tenantVerification.findUniqueOrThrow({ where: { id: theVerificationId() } });
    assert.deepStrictEqual([row.status, row.reviewedBy, row.reason], ['pending_review', null, null]);
    assert.deepStrictEqual(
        (await announcements()).filter((e) => DECIDED.includes(e.verification_status)),
        []
    );
    const audited = await fixturesPrisma.auditLog.count({
        where: { tenantId: theCompany().tenantId, action: 'tenant.verified', actor: { startsWith: 'super_admin:' } }
    });
    assert.strictEqual(audited, 0);
});

Then('verification_status is {string} on the company and on the case', async function (status: string) {
    const tenant = await fixturesPrisma.tenant.findUniqueOrThrow({ where: { id: theCompany().tenantId }, select: { verificationStatus: true } });
    const row = await fixturesPrisma.tenantVerification.findUniqueOrThrow({ where: { id: theVerificationId() }, select: { status: true } });
    assert.deepStrictEqual([tenant.verificationStatus, row.status], [status, status]);
});

Then("each case's workflow was signalled its decision, in order: {string}", async function (chain: string) {
    const cases = await fixturesPrisma.tenantVerification.findMany({
        where: { tenantId: theCompany().tenantId, verificationType: 'company' },
        orderBy: { createdAt: 'asc' },
        select: { temporalWorkflowId: true, status: true }
    });
    const decided = cases.filter((c) => DECIDED.includes(c.status));
    assert.deepStrictEqual(
        chain.split(', '),
        decided.map((c) => c.status)
    );
    assert.deepStrictEqual(
        fakeAccountVerificationGateway.signalled,
        decided.map((c) => ({ workflowId: c.temporalWorkflowId, status: c.status }))
    );
});

Then("the Owner's notice is announced: {string} with the reason {string}", async function (status: string, reason: string) {
    const latest = (await announcements()).at(-1);
    assert.ok(latest, 'No tenant.verified was emitted');
    // notification-service mails and feeds the tenant's Owner on a verified or rejected tenant.verified, with its reason.
    assert.deepStrictEqual(
        [latest.tenant_id, latest.verification_status, latest.reason, latest.decided_by],
        [theCompany().tenantId, status, reason, 'staff:kratos-bdd-staff']
    );
});
