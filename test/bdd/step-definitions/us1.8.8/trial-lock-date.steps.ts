/** US1.8.8 — the day a trial was locked. Reuses the signed-up company of billing-plan.steps.ts (and its cleanup). */

import { Given, Then, When } from '@cucumber/cucumber';
import assert from 'assert';

import { PrivilegedDatabaseService } from '../../../../src/database/privileged-database.service';
import { PlanStateService, type TenantPlanChange } from '../../../../src/features/billing/plan-state.service';
import { getTestApp } from '../../support/app.bootstrap';
import { fixturesPrisma } from '../../support/db.fixtures';
import { theCompany } from '../common/billing-plan.steps';

const DAY_MS = 86_400_000;

/** The change the trial sweep or the Stripe webhook makes for this company. */
async function apply(change: TenantPlanChange): Promise<void> {
    const app = getTestApp();
    await app.get(PrivilegedDatabaseService).$transaction((tx) => app.get(PlanStateService).apply(tx, theCompany().tenantId, change));
}

const company = () => fixturesPrisma.tenant.findUniqueOrThrow({ where: { id: theCompany().tenantId } });

async function assertLockedDaysAgo(days: number): Promise<void> {
    const { planState, trialLockedAt } = await company();
    assert.strictEqual(planState, 'trial_locked');
    assert.ok(trialLockedAt, 'trial_locked_at is not set');
    assert.ok(Math.abs(Date.now() - days * DAY_MS - trialLockedAt.getTime()) < 60_000, `Locked at ${trialLockedAt.toISOString()}`);
}

Given('that was {int} days ago', async function (days: number) {
    await fixturesPrisma.tenant.update({ where: { id: theCompany().tenantId }, data: { trialLockedAt: new Date(Date.now() - days * DAY_MS) } });
});

When('that company adds a card', async function () {
    await apply({ cardOnFileAt: new Date() });
});

When("that company's trial is swept again", async function () {
    await apply({ trialExpired: true });
});

Then('the trial lock of that company dates from now', async function () {
    await assertLockedDaysAgo(0);
});

Then('the trial lock of that company dates from {int} days ago', async function (days: number) {
    await assertLockedDaysAgo(days);
});

Then('that company has no trial lock', async function () {
    const { planState, trialLockedAt } = await company();
    assert.deepStrictEqual([planState, trialLockedAt], ['ok', null]);
});
