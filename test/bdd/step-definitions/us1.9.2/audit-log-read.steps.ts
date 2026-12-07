/**
 * Reading the audit trail (US1.9.2). Reuses the signed-up company of `billing-plan.steps.ts` (same Before/After
 * clean-up). The rows are written by real actions through the HTTP stack and read back through
 * `GET /v1/audit-log` against the real Postgres, the test a mocked unit test could not be (F3).
 */

import { After, Before, Given, Then, When } from '@cucumber/cucumber';
import assert from 'assert';
import { ulid } from 'ulid';

import { ALL_PERMISSIONS } from '../../../../src/common/auth/authz/permission-catalog';
import { TenantStatus } from '../../../../src/domains/tenant/tenant.types';
import { RetentionSweeperWorker } from '../../../../src/features/retention/retention-sweeper.worker';
import { getTestApp } from '../../support/app.bootstrap';
import { cleanupTenant, createActiveTenant, fixturesPrisma, purgeAuditRows } from '../../support/db.fixtures';
import { makeActiveUserToken, makeApiKeyToken, makeServiceToken } from '../../support/jwt.helper';
import { setKetoTuples } from '../../support/nock.setup';
import type { BddWorldInterface } from '../../support/world';
import { theCompany } from '../common/billing-plan.steps';

const OTHER_TENANT = 'bdd-audit-other-tenant';

type Entry = Record<string, unknown> & { id: string; action: string };
type Page = { data: Entry[]; has_more: boolean; next_cursor: string | null };
let firstPage: Page | null = null;
let period: { from: Date; to: Date } | null = null;

const page = (world: BddWorldInterface): Page => world.response?.body as Page;

After({ tags: '@audit-log-read' }, async function () {
    firstPage = null;
    period = null;
    await purgeAuditRows([OTHER_TENANT]);
});

const DAY_MS = 86_400_000;
const daysAgo = (days: number): Date => new Date(Date.now() - days * DAY_MS);

/** AC3: three tenants of their own, one per age; removed with their rows afterwards. */
type Aged = 'active' | 'closed11' | 'closed13';
let aged: Record<Aged, string> = { active: '', closed11: '', closed13: '' };

Before({ tags: '@audit-retention' }, function () {
    aged = { active: ulid(), closed11: ulid(), closed13: ulid() };
});

After({ tags: '@audit-retention' }, async function () {
    for (const id of Object.values(aged)) {
        await cleanupTenant(id);
    }
});

async function agedTenant(which: Aged, closedMonthsAgo: number | null, entryDaysAgo: number): Promise<void> {
    const id = aged[which];
    await createActiveTenant(id);
    if (closedMonthsAgo !== null) {
        await fixturesPrisma.tenant.update({ where: { id }, data: { status: TenantStatus.CLOSED, deletedAt: daysAgo(closedMonthsAgo * 30.5) } });
    }
    await fixturesPrisma.auditLog.create({
        data: { id: ulid(), tenantId: id, actor: `user:${ulid()}`, action: 'tenant_setting.updated', occurredAt: daysAgo(entryDaysAgo) }
    });
}

const auditCount = (which: Aged): Promise<number> => fixturesPrisma.auditLog.count({ where: { tenantId: aged[which] } });

async function readTrail(world: BddWorldInterface, query: Record<string, string>): Promise<void> {
    world.response = await world.agent().get('/api/v1/audit-log').query(query).set('Authorization', `Bearer ${world.currentToken}`);
    assert.strictEqual(world.response.status, 200, JSON.stringify(world.response.body));
}

async function putSettings(world: BddWorldInterface, currencyCode: string): Promise<void> {
    const response = await world.agent().put('/api/v1/tenant-settings').set('Authorization', `Bearer ${world.currentToken}`).send({ currencyCode });
    assert.strictEqual(response.status, 200, `settings refused: ${JSON.stringify(response.body)}`);
}

// â”€â”€â”€ Given â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

Given('that company changed its currency from {string} to {string}', async function (this: BddWorldInterface, from: string, to: string) {
    await putSettings(this, from);
    await putSettings(this, to);
});

Given('another company has an audit entry {string}', async function (action: string) {
    await fixturesPrisma.auditLog.create({
        data: { id: ulid(), tenantId: OTHER_TENANT, actor: 'service:tenant-svc', action, occurredAt: new Date() }
    });
});

Given('I am a member of that billing company without tenant:read', function (this: BddWorldInterface) {
    // The route checks tenant:read live (v5.3 API §3.17), so Keto, not the token, must lack it. Fresh subject: decisions are cached.
    const perms = ALL_PERMISSIONS.filter((p) => p !== 'tenant:read');
    const userId = `user-bdd-no-audit-read-${ulid()}`;
    setKetoTuples(`user:${userId}`, theCompany().tenantId, perms);
    this.currentToken = makeActiveUserToken(theCompany().tenantId, userId, [...perms]);
});

Given(
    /^that company's trail also holds "([a-z_.]+)" by "([^"]+)" on ([a-z_]+) "([^"]+)", (\d+) days ago$/,
    async function (action: string, actor: string, targetType: string, targetId: string, days: string) {
        await fixturesPrisma.auditLog.create({
            data: { id: ulid(), tenantId: theCompany().tenantId, actor, action, targetType, targetId, occurredAt: daysAgo(Number(days)) }
        });
    }
);

Given('an active tenant whose audit entry is {int} years old', async function (years: number) {
    await agedTenant('active', null, years * 365);
});

Given('a tenant closed {int} months ago, with an audit entry', async function (months: number) {
    await agedTenant(months === 11 ? 'closed11' : 'closed13', months, months * 31);
});

// â”€â”€â”€ When â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

When('I read the audit log filtered by actor {string}', async function (this: BddWorldInterface, who: string) {
    assert.strictEqual(who, 'the Owner');
    await readTrail(this, { actor: `user:${theCompany().ownerUserId}` });
});

When('I read the audit log filtered by action {string}', async function (this: BddWorldInterface, action: string) {
    await readTrail(this, { action });
});

When('I read the audit log filtered by target {string} {string}', async function (this: BddWorldInterface, targetType: string, targetId: string) {
    await readTrail(this, { target_type: targetType, target_id: targetId });
});

When('I read the audit log for the period from {int} to {int} days ago', async function (this: BddWorldInterface, from: number, to: number) {
    await readTrail(this, { from: daysAgo(from).toISOString(), to: daysAgo(to).toISOString() });
});

When('I read the audit log for the period from {int} day(s) ago to now', async function (this: BddWorldInterface, from: number) {
    period = { from: daysAgo(from), to: new Date(Date.now() + 60_000) };
    await readTrail(this, { from: period.from.toISOString(), to: period.to.toISOString() });
});

When("that company's secret API key calls {string}", async function (this: BddWorldInterface, path: string) {
    this.response = await this.agent()
        .get(path)
        .set('Authorization', `Bearer ${makeApiKeyToken(theCompany().tenantId)}`);
});

When('a service holding a client-credentials token calls {string}', async function (this: BddWorldInterface, path: string) {
    this.response = await this.agent()
        .get(path)
        .set('Authorization', `Bearer ${makeServiceToken('svc-bdd-audit-reader')}`);
});

When('the nightly retention job runs', async function () {
    const worker = getTestApp().get(RetentionSweeperWorker) as unknown as { processJob(): Promise<unknown> };
    await worker.processJob();
});

When('I follow the next cursor with that token', async function (this: BddWorldInterface) {
    firstPage = page(this);
    assert.ok(firstPage.next_cursor, 'the first page has no next_cursor');
    this.response = await this.agent()
        .get(`/api/v1/audit-log?limit=1&starting_after=${firstPage.next_cursor}`)
        .set('Authorization', `Bearer ${this.currentToken}`);
});

// â”€â”€â”€ Then â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

Then("the entries are exactly the Owner's, every one of them", async function (this: BddWorldInterface) {
    const owner = `user:${theCompany().ownerUserId}`;
    const entries = page(this).data;
    const stored = await fixturesPrisma.auditLog.count({ where: { tenantId: theCompany().tenantId, actor: owner } });
    assert.ok(stored >= 2, `only ${stored} entries by the Owner`);
    assert.strictEqual(entries.length, stored);
    entries.forEach((entry) => assert.strictEqual(entry.actor, owner));
});

Then('the page holds every entry of that company in that period, and none from before it', async function (this: BddWorldInterface) {
    assert.ok(period, 'no period was read');
    const { from, to } = period;
    const stored = await fixturesPrisma.auditLog.count({ where: { tenantId: theCompany().tenantId, occurredAt: { gte: from, lt: to } } });
    const entries = page(this).data;
    assert.ok(stored >= 2, `only ${stored} entries in the period`);
    assert.strictEqual(entries.length, stored);
    entries.forEach((entry) => assert.ok(Date.parse(String(entry.occurred_at)) >= from.getTime(), `${entry.id} is older than the period`));
    assert.ok(!entries.some((entry) => entry.action === 'program.updated'), 'the 40-day-old entry is in the page');
});

Then(
    'the trail holds an {string} entry by the Owner, with the filter action {string}',
    async function (this: BddWorldInterface, action: string, filtered: string) {
        const reads = await fixturesPrisma.auditLog.findMany({
            where: { tenantId: theCompany().tenantId, action, actor: `user:${theCompany().ownerUserId}` }
        });
        assert.ok(
            reads.some((read) => (read.after as Record<string, unknown> | null)?.action === filtered),
            `no ${action} entry with the filter: ${JSON.stringify(reads)}`
        );
    }
);

Then('the first audit entry is this very read, by the Owner', function (this: BddWorldInterface) {
    const [first] = page(this).data;
    assert.strictEqual(first!.action, 'audit_log.read');
    assert.strictEqual(first!.actor, `user:${theCompany().ownerUserId}`);
});

Then("the active tenant's audit entry is kept", async function () {
    assert.strictEqual(await auditCount('active'), 1);
});

Then('the tenant closed 11 months ago keeps its audit entry', async function () {
    assert.strictEqual(await auditCount('closed11'), 1);
});

Then('the tenant closed 13 months ago has no audit entry left', async function () {
    assert.strictEqual(await auditCount('closed13'), 0);
});

Then(
    /^the (first|next) audit entry is "([^"]+)" by the Owner, from "([^"]+)" to "([^"]+)"$/,
    function (this: BddWorldInterface, which: string, action: string, from: string, to: string) {
        const first = page(this).data[which === 'first' ? 0 : 1];
        assert.strictEqual(first!.action, action);
        assert.strictEqual(first!.actor, `user:${theCompany().ownerUserId}`);
        assert.deepStrictEqual(first!.before, { currency_code: from });
        assert.deepStrictEqual(first!.after, { currency_code: to });
    }
);

Then('the audit entries are newest first', function (this: BddWorldInterface) {
    const times = page(this).data.map((entry) => Date.parse(String(entry.occurred_at)));
    assert.deepStrictEqual(
        times,
        [...times].sort((a, b) => b - a)
    );
});

Then('no audit entry carries an IP hash', function (this: BddWorldInterface) {
    assert.ok(page(this).data.length > 0, 'no entries to check');
    page(this).data.forEach((entry) => assert.ok(!('ip_hash' in entry), `entry ${entry.id} carries ip_hash`));
});

Then('every audit entry is a {string}', function (this: BddWorldInterface, action: string) {
    page(this).data.forEach((entry) => assert.strictEqual(entry.action, action));
});

Then('there is exactly {int} audit entr(y)(ies)', function (this: BddWorldInterface, count: number) {
    assert.strictEqual(page(this).data.length, count);
});

Then('there is exactly {int} audit entry, and more after it', function (this: BddWorldInterface, count: number) {
    assert.strictEqual(page(this).data.length, count);
    assert.strictEqual(page(this).has_more, true);
});

Then('the page holds an older audit entry than the first page', function (this: BddWorldInterface) {
    const [older] = page(this).data;
    assert.ok(older && firstPage?.data[0], 'missing entries');
    assert.ok(older.id < firstPage.data[0].id, `${older.id} is not older than ${firstPage.data[0].id}`);
});
