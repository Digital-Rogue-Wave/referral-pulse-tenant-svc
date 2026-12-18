/**
 * The current plan and its referral ARR cap (US1.8.1). Each scenario signs a fresh company up (on the trial, one
 * Owner) and removes it afterwards; their slugs start with `bdd-bp-`. The public plan list is cached in
 * Redis, so it is cleared first to read what the seed holds.
 */

import { After, Before, DataTable, Given, Then, When } from '@cucumber/cucumber';
import assert from 'assert';
import { randomUUID } from 'crypto';

import type { Message } from '@aws-sdk/client-sqs';

import { PLAN_CAP_CURRENCY, referralArrCapOf } from '../../../../src/common/enums/billing.enum';
import { PrivilegedDatabaseService } from '../../../../src/database/privileged-database.service';
import { PlanStateService } from '../../../../src/features/billing/plan-state.service';
import { PlanService } from '../../../../src/features/billing/plan.service';
import { ConsentConsumer } from '../../../../src/features/compliance/consent.consumer';
import { getTestApp } from '../../support/app.bootstrap';
import { makeActiveUserToken } from '../../support/jwt.helper';
import { cleanupTenant, fixturesPrisma, clearBddStripeEvents } from '../../support/db.fixtures';
import type { BddWorldInterface } from '../../support/world';

const SLUG_PREFIX = 'bdd-bp-';

let company: { tenantId: string; ownerUserId: string } | null = null;

async function removeCompanies(): Promise<void> {
    const tenants = await fixturesPrisma.tenant.findMany({ where: { slug: { startsWith: SLUG_PREFIX } }, select: { id: true } });
    for (const tenant of tenants) {
        await cleanupTenant(tenant.id);
    }
    await clearBddStripeEvents();
}

Before(
    {
        tags: '@billing-plan or @billing-plan-change or @invoice-history or @audit-trail or @audit-log-read or @connection-revoke or @connection-create or @row-level-security or @api-key-revoked or @company-verification or @connection-lifecycle or @data-subject-request or @owner-settings or @user-disable or @signed-up-company'
    },
    async function () {
        company = null;
        await removeCompanies();
        await getTestApp().get(PlanService).invalidateCaches();
    }
);

After(
    {
        tags: '@billing-plan or @billing-plan-change or @invoice-history or @audit-trail or @audit-log-read or @connection-revoke or @connection-create or @row-level-security or @api-key-revoked or @company-verification or @connection-lifecycle or @data-subject-request or @owner-settings or @user-disable or @signed-up-company'
    },
    async function () {
        await removeCompanies();
    }
);

export function theCompany(): { tenantId: string; ownerUserId: string } {
    assert.ok(company, 'No company signed up in this scenario');
    return company;
}

// ─── Given / When ────────────────────────────────────────────────────────────

Given('a company has signed itself up for billing', async function (this: BddWorldInterface) {
    const identityId = `kratos-bdd-bp-${randomUUID()}`;
    const response = await this.agent()
        .post('/api/v1/webhook/ory/signup')
        .set('x-ory-api-key', String(process.env['ORY_WEBHOOK_API_KEY']))
        .send({
            identity: {
                id: identityId,
                traits: { email: `${identityId}@acme.com`, tenantName: `bdd-bp ${randomUUID().slice(0, 8)}`, company: { country: 'DE' } }
            }
        });
    assert.strictEqual(response.status, 201, `Sign-up failed: ${JSON.stringify(response.body)}`);
    const tenantId = (response.body as { tenant_id: string }).tenant_id;
    const owner = await fixturesPrisma.user.findFirstOrThrow({ where: { tenantId, kratosIdentityId: identityId }, select: { id: true } });
    company = { tenantId, ownerUserId: owner.id };
});

Given("I am that billing company's Owner", function (this: BddWorldInterface) {
    this.currentToken = makeActiveUserToken(theCompany().tenantId, theCompany().ownerUserId);
});

/**
 * The trial sweep's decision for this one company (the sweep itself, with its paying and manual-invoicing exceptions, is
 * unit-tested; running it here would sweep every tenant of the shared database).
 */
Given("that company's trial expired without a card", async function () {
    const app = getTestApp();
    await app.get(PrivilegedDatabaseService).$transaction((tx) => app.get(PlanStateService).apply(tx, theCompany().tenantId, { trialExpired: true }));
});

/** Analytics' daily `analytics.referral_arr_computed`, as SNS fans it out to this service's queue (v5.3 R-ACT-10). */
When(
    /^analytics reports a referral ARR of (\d+) for that company computed at "([^"]+)"$/,
    async function (this: BddWorldInterface, referralArr: string, computedAt: string) {
        const event = {
            event_id: randomUUID(),
            event_type: 'analytics.referral_arr_computed',
            tenant: { tenant_id: theCompany().tenantId },
            properties: { referral_arr_12m: Number(referralArr), currency: PLAN_CAP_CURRENCY, computed_at: computedAt }
        };
        await getTestApp()
            .get(ConsentConsumer)
            .handle({ MessageId: randomUUID(), Body: JSON.stringify(event) } as Message);
    }
);

// ─── Then ────────────────────────────────────────────────────────────────────

/** v5.3 Event Model `tenant.plan_state_changed`, as queued in the outbox for this company, oldest first. */
Then("that company's plan-state changes in the outbox are:", async function (table: DataTable) {
    const rows = await fixturesPrisma.eventOutbox.findMany({
        where: { tenantId: theCompany().tenantId, eventType: 'tenant.plan_state_changed' },
        orderBy: [{ occurredAt: 'asc' }, { id: 'asc' }]
    });
    const queued = rows.map((row) => {
        const p = (row.payload as { properties: Record<string, unknown> }).properties;
        return { plan: p['plan'], plan_state: p['plan_state'], previous_state: p['previous_state'], reason: p['reason'] };
    });
    assert.deepStrictEqual(queued, table.hashes());
});

Then('the plans offered are {string}', function (this: BddWorldInterface, names: string) {
    const plans = this.response?.body as { name: string }[];
    assert.deepStrictEqual(plans.map((p) => p.name).sort(), names.split(', ').sort());
});

Then('every plan has its referral ARR cap in {string} and a {string} field', function (this: BddWorldInterface, currency: string, field: string) {
    for (const plan of this.response?.body as Record<string, unknown>[]) {
        const name = String(plan['name']);
        assert.deepStrictEqual(plan['cap'], { referral_arr: referralArrCapOf(name), currency }, `${name} cap`);
        assert.ok(field in plan, `${name} has no "${field}" field`);
    }
});
