/**
 * US1.7.3 — the tenant record (GET /v1/tenant) and the tenant settings (PATCH /v1/tenant/settings, v5.2 API §3.17).
 * Reuses the signed-up company of `common/billing-plan.steps.ts`, the settings PATCH of `common/owner-settings.steps.ts`
 * and the Keto steps of `us1.6.4`; what is announced is read from the real outbox, what is audited from `audit_log`.
 */

import { After, Then, When } from '@cucumber/cucumber';
import assert from 'assert';
import { randomUUID } from 'crypto';

import { clearKetoTuples } from '../../support/nock.setup';
import { fixturesPrisma } from '../../support/db.fixtures';
import type { BddWorldInterface } from '../../support/world';
import { theCompany } from '../common/billing-plan.steps';

const PARIS = { line1: '1 rue de Rivoli', postal_code: '75001', city: 'Paris', country: 'FR' };

After({ tags: '@owner-settings' }, function () {
    try {
        clearKetoTuples(`user:${theCompany().ownerUserId}`);
    } catch {
        // no company in this scenario: nothing was set
    }
});

async function settingsOf(world: BddWorldInterface): Promise<Record<string, unknown>> {
    const response = await world.agent().get('/api/v1/tenant/settings').set('Authorization', `Bearer ${world.currentToken}`);
    assert.strictEqual(response.status, 200, JSON.stringify(response.body));
    return response.body as Record<string, unknown>;
}

async function outboxRows(eventType: string): Promise<Array<Record<string, unknown>>> {
    const rows = await fixturesPrisma.eventOutbox.findMany({ where: { tenantId: theCompany().tenantId, eventType }, orderBy: { createdAt: 'asc' } });
    return rows.map((row) => (row.payload as { properties: Record<string, unknown> }).properties);
}

async function latest(eventType: string): Promise<Record<string, unknown>> {
    const rows = await outboxRows(eventType);
    assert.ok(rows.length > 0, `no ${eventType} in the outbox`);
    return rows[rows.length - 1]!;
}

// ─── When ────────────────────────────────────────────────────────────────────

When('I send the profile update with {string} set to {string}', async function (this: BddWorldInterface, field: string, value: string) {
    this.response = await this.agent()
        .put('/api/v1/tenants')
        .set('Authorization', `Bearer ${this.currentToken}`)
        .set('Idempotency-Key', `bdd-profile-${randomUUID()}`)
        .field('data', JSON.stringify({ [field]: /^\d+$/.test(value) ? Number(value) : value }));
});

// ─── Then ────────────────────────────────────────────────────────────────────

Then(
    'the tenant record reads plan {string}, verification {string}, retention {int} and region {string}',
    function (this: BddWorldInterface, plan: string, verification: string, retention: number, region: string) {
        const body = this.response?.body as Record<string, unknown>;
        assert.deepStrictEqual(Object.keys(body).sort(), [
            'billing_country',
            'data_region',
            'id',
            'name',
            'plan',
            'retention_months',
            'slug',
            'verification_status'
        ]);
        assert.deepStrictEqual(
            [body['plan'], body['verification_status'], body['retention_months'], body['data_region'], body['billing_country']],
            [plan, verification, retention, region, 'DE']
        );
    }
);

Then("the tenant record's billing country is {string}", function (this: BddWorldInterface, country: string) {
    assert.strictEqual(this.response.status, 200);
    assert.strictEqual((this.response.body as Record<string, unknown>)['billing_country'], country);
});

Then('the tenant settings read retention {int}', async function (this: BddWorldInterface, retention: number) {
    assert.strictEqual((await settingsOf(this))['retention_months'], retention);
});

Then(
    'the settings read billing country {string}, the Paris address and VAT id {string}',
    function (this: BddWorldInterface, country: string, vatId: string) {
        assert.deepStrictEqual(this.response.body, { billing_country: country, legal_address: PARIS, vat_id: vatId, retention_months: 24 });
    }
);

Then('no {string} is in the outbox', async function (eventType: string) {
    assert.strictEqual((await outboxRows(eventType)).length, 0);
});

Then(
    "the latest {string} names {string} and snapshots the company's billing country and retention {int}",
    async function (eventType: string, fields: string, retention: number) {
        const properties = await latest(eventType);
        assert.deepStrictEqual(properties['changed_fields'], fields.split(','));
        assert.strictEqual(properties['billing_country'], 'DE');
        assert.strictEqual(properties['retention_months'], retention);
    }
);

Then(
    'the latest {string} names {string}, snapshots billing country {string}, and carries no address nor VAT id',
    async function (eventType: string, fields: string, country: string) {
        const properties = await latest(eventType);
        assert.deepStrictEqual(properties, {
            tenant_id: theCompany().tenantId,
            changed_fields: fields.split(','),
            billing_country: country,
            retention_months: 24,
            actor: `user:${theCompany().ownerUserId}`
        });
    }
);

Then(
    'that audit row is by the Owner, from billing country {string} to {string}, with the address and VAT id it set',
    async function (from: string, to: string) {
        const [row] = await fixturesPrisma.auditLog.findMany({ where: { tenantId: theCompany().tenantId, action: 'tenant.settings_updated' } });
        assert.ok(row, 'no tenant.settings_updated audit row');
        assert.strictEqual(row.actor, `user:${theCompany().ownerUserId}`);
        assert.deepStrictEqual(row.before, { billingCountry: from, legalAddress: null, vatId: null });
        assert.deepStrictEqual(row.after, {
            billingCountry: to,
            legalAddress: { line1: PARIS.line1, postalCode: PARIS.postal_code, city: PARIS.city, country: PARIS.country },
            vatId: 'FR40303265045'
        });
    }
);
