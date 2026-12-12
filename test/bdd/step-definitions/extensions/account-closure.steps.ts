/**
 * Account closure (v5.3 R-ACT-12). Reuses the signed-up company of `billing-plan.steps.ts` (same Before/After clean-up).
 * The routes run through the real HTTP stack and the real Postgres; Kratos (the Owner's latest sign-in and the identity
 * deletion of the saga) is stood in for with nock. The sweep is run directly, at a time past the export window.
 */

import { Given, Then, When } from '@cucumber/cucumber';
import assert from 'assert';
import nock from 'nock';
import { ulid } from 'ulid';

import { TenantDeletionService } from '../../../../src/features/tenant-deletion/tenant-deletion.service';
import { getTestApp } from '../../support/app.bootstrap';
import { fixturesPrisma } from '../../support/db.fixtures';
import { lastSignedIn } from '../../support/nock.setup';
import type { BddWorldInterface } from '../../support/world';
import { theCompany } from '../common/billing-plan.steps';

const KRATOS_ADMIN = 'http://localhost:4434';
const DAY_MS = 86_400_000;

async function ownerIdentity(): Promise<string> {
    const owner = await fixturesPrisma.user.findUniqueOrThrow({ where: { id: theCompany().ownerUserId }, select: { kratosIdentityId: true } });
    return owner.kratosIdentityId!;
}

async function close(world: BddWorldInterface): Promise<void> {
    world.response = await world
        .agent()
        .post('/api/v1/tenant/close')
        .set('Authorization', `Bearer ${world.currentToken}`)
        .set('Idempotency-Key', `bdd-close-${ulid()}`);
}

const tenantRow = () => fixturesPrisma.tenant.findUniqueOrThrow({ where: { id: theCompany().tenantId } });

async function outboxProperties(eventType: string): Promise<Record<string, unknown>> {
    const rows = await fixturesPrisma.eventOutbox.findMany({ where: { tenantId: theCompany().tenantId, eventType } });
    assert.strictEqual(rows.length, 1, `${eventType} rows in the outbox: ${rows.length}`);
    return (rows[0]!.payload as { properties: Record<string, unknown> }).properties;
}

// ─── When ────────────────────────────────────────────────────────────────────

Given('I last signed in {int} minute(s) ago', async function (minutes: number) {
    lastSignedIn(await ownerIdentity(), minutes);
});

When('I close the account', async function (this: BddWorldInterface) {
    await close(this);
});

When('I cancel the closure', async function (this: BddWorldInterface) {
    this.response = await this.agent()
        .post('/api/v1/tenant/close/cancel')
        .set('Authorization', `Bearer ${this.currentToken}`)
        .set('Idempotency-Key', `bdd-close-cancel-${ulid()}`);
});

When("I change the account's settings", async function (this: BddWorldInterface) {
    this.response = await this.agent()
        .put('/api/v1/tenant-settings')
        .set('Authorization', `Bearer ${this.currentToken}`)
        .send({ currencyCode: 'EUR' });
});

When('the export window has passed and the deletion sweep runs', async function () {
    assert.strictEqual((await tenantRow()).status, 'closing');
    nock(KRATOS_ADMIN)
        .delete(`/admin/identities/${await ownerIdentity()}`)
        .reply(204);
    const done = await getTestApp()
        .get(TenantDeletionService)
        .execute(theCompany().tenantId, new Date(Date.now() + 31 * DAY_MS));
    assert.strictEqual(done, true, 'the sweep did nothing');
});

// ─── Then ────────────────────────────────────────────────────────────────────

Then('the account is closing, with an export window ending in {int} days', async function (this: BddWorldInterface, days: number) {
    const tenant = await tenantRow();
    assert.strictEqual(tenant.status, 'closing');
    assert.ok(tenant.closingAt && tenant.exportWindowEndsAt, 'closing_at / export_window_ends_at not set');
    assert.strictEqual(tenant.exportWindowEndsAt.getTime() - tenant.closingAt.getTime(), days * DAY_MS);
    const body = this.response.body as { status: string; export_window_ends_at: string };
    assert.strictEqual(body.status, 'closing');
    assert.strictEqual(body.export_window_ends_at, tenant.exportWindowEndsAt.toISOString());
});

Then('tenant.closing is in the outbox, requested by me, with that window', async function () {
    const tenant = await tenantRow();
    assert.deepStrictEqual(await outboxProperties('tenant.closing'), {
        tenant_id: tenant.id,
        requested_by: `user:${theCompany().ownerUserId}`,
        export_window_ends_at: tenant.exportWindowEndsAt!.toISOString(),
        closed_at: null
    });
});

Then('the account is active, with no export window', async function () {
    const tenant = await tenantRow();
    assert.strictEqual(tenant.status, 'active');
    assert.strictEqual(tenant.closingAt, null);
    assert.strictEqual(tenant.exportWindowEndsAt, null);
});

Then('the account is closed and its data deleted', async function () {
    const tenant = await tenantRow();
    assert.strictEqual(tenant.status, 'closed');
    assert.ok(tenant.deletedAt, 'deleted_at not set');
    assert.strictEqual(tenant.name, 'Deleted tenant');
});

Then('tenant.closed is in the outbox, requested by me, with the window and the closing time', async function () {
    const tenant = await tenantRow();
    const properties = await outboxProperties('tenant.closed');
    assert.strictEqual(properties['requested_by'], `user:${theCompany().ownerUserId}`);
    assert.strictEqual(properties['export_window_ends_at'], tenant.exportWindowEndsAt!.toISOString());
    assert.strictEqual(properties['closed_at'], tenant.deletedAt!.toISOString());
});
