/**
 * US1.7.3 — the tenant record (GET /v1/tenant) and the tenant settings (PATCH /v1/tenant/settings, v5.2 API §3.17).
 * Reuses the signed-up company of `common/billing-plan.steps.ts`, the settings PATCH of `common/owner-settings.steps.ts`
 * and defines the Owner's Keto and token steps (moved from the removed `us1.6.4`); what is announced is read from the real outbox, what is audited from `audit_log`.
 */

import { After, Given, Then, When } from '@cucumber/cucumber';
import assert from 'assert';
import { randomUUID } from 'crypto';

import { ALL_PERMISSIONS, ROLE_GRANTS } from '../../../../src/common/auth/authz/permission-catalog';
import { RoleEnum } from '../../../../src/common/enums/role.enum';
import nock from 'nock';
import { clearKetoTuples, ketoChecksFor, setKetoTuples, stubKratosIdentity } from '../../support/nock.setup';
import { fixturesPrisma } from '../../support/db.fixtures';
import { makeActiveUserToken } from '../../support/jwt.helper';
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

const ownerSubject = (): string => `user:${theCompany().ownerUserId}`;

function ownerToken(perms: readonly string[]): string {
    return makeActiveUserToken(theCompany().tenantId, theCompany().ownerUserId, [...perms]);
}

Given("Keto holds the Owner role's tuples for me", function () {
    setKetoTuples(ownerSubject(), theCompany().tenantId, ROLE_GRANTS[RoleEnum.OWNER]);
});

Given('Keto no longer holds my {string} tuple, while my token still carries it', function (this: BddWorldInterface, permission: string) {
    assert.ok(this.currentToken, 'No token');
    setKetoTuples(
        ownerSubject(),
        theCompany().tenantId,
        ROLE_GRANTS[RoleEnum.OWNER].filter((held) => held !== permission)
    );
});

Given('my token carries every permission but {string}', function (this: BddWorldInterface, permission: string) {
    this.currentToken = ownerToken([...ALL_PERMISSIONS].filter((held) => held !== permission));
});

Given('my token carries only {string}', function (this: BddWorldInterface, permission: string) {
    this.currentToken = ownerToken([permission]);
});

Then('Keto was asked {string} for my session', function (permission: string) {
    const [namespace, relation] = permission.split(':');
    const asked = ketoChecksFor(ownerSubject()).filter((check) => check.namespace === namespace && check.relation === relation);
    assert.strictEqual(asked.length, 1, `Keto was asked ${permission} ${asked.length} times`);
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
    'the tenant record reads plan {string}, retention {int} and region {string}',
    function (this: BddWorldInterface, plan: string, retention: number, region: string) {
        const body = this.response?.body as Record<string, unknown>;
        assert.deepStrictEqual(Object.keys(body).sort(), [
            'billing_country',
            'brand',
            'card_on_file',
            'data_region',
            'id',
            'name',
            'payout_schedule',
            'plan',
            'plan_state',
            'retention_months',
            'slug',
            'trial_ends_at',
            'website_url'
        ]);
        assert.deepStrictEqual(
            [body['plan'], body['retention_months'], body['data_region'], body['billing_country']],
            [plan, retention, region, 'DE']
        );
        // v5.3 API: a fresh company is in its trial, with no card on file and the default settings.
        assert.deepStrictEqual(
            [body['plan_state'], body['card_on_file'], body['website_url'], body['brand'], body['payout_schedule']],
            ['ok', false, null, null, 'daily']
        );
        assert.ok(!Number.isNaN(Date.parse(String(body['trial_ends_at']))), `trial_ends_at is ${String(body['trial_ends_at'])}`);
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
        assert.deepStrictEqual(this.response.body, {
            billing_country: country,
            legal_address: PARIS,
            vat_id: vatId,
            retention_months: 24,
            website_url: null,
            brand: null,
            payout_schedule: 'daily'
        });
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
            website_url: null,
            brand_logo_url: null,
            brand_primary_color: null,
            brand_font: null,
            payout_schedule: 'daily',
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

// ─── v5.3: website, brand and payout schedule (R-ACT-08: the payout schedule asks for the password again) ──

const KRATOS_PUBLIC = 'http://localhost:4433';
const OWNER_PASSWORD = 'the-owner-password';

Given('Kratos holds my password', async function () {
    const owner = await fixturesPrisma.user.findUniqueOrThrow({
        where: { id: theCompany().ownerUserId },
        select: { kratosIdentityId: true, email: true }
    });
    assert.ok(owner.kratosIdentityId, 'the Owner has no Kratos identity');
    stubKratosIdentity(owner.kratosIdentityId, owner.email);
    nock(KRATOS_PUBLIC).persist().get('/self-service/login/api').reply(200, { id: 'bdd-login-flow' });
    nock(KRATOS_PUBLIC)
        .persist()
        .post('/self-service/login', (body: { identifier?: string; password?: string }) => body.identifier === owner.email)
        .query({ flow: 'bdd-login-flow' })
        .reply((_uri, body) => ((body as { password?: string }).password === OWNER_PASSWORD ? [200, {}] : [400, { ui: { messages: [] } }]));
});

When('I change the payout schedule to {string} with my password', async function (this: BddWorldInterface, schedule: string) {
    this.response = await patchSettings(this, { payout_schedule: schedule, password: OWNER_PASSWORD });
});

When(
    'I change the payout schedule to {string} with the password {string}',
    async function (this: BddWorldInterface, schedule: string, password: string) {
        this.response = await patchSettings(this, { payout_schedule: schedule, password });
    }
);

function patchSettings(world: BddWorldInterface, body: Record<string, unknown>) {
    return world
        .agent()
        .patch('/api/v1/tenant/settings')
        .set('Authorization', `Bearer ${world.currentToken}`)
        .set('Idempotency-Key', `bdd-settings-${randomUUID()}`)
        .send(body);
}

Then(
    'the settings read website {string}, the brand and payout schedule {string}',
    async function (this: BddWorldInterface, website: string, schedule: string) {
        const settings = await settingsOf(this);
        assert.deepStrictEqual(
            [settings['website_url'], settings['brand'], settings['payout_schedule']],
            [website, { logo_url: 'https://cdn.acme.com/logo.png', primary_color: '#1A2B3C', font: 'Inter' }, schedule]
        );
    }
);

Then('the settings read no website and no brand', async function (this: BddWorldInterface) {
    const settings = await settingsOf(this);
    assert.deepStrictEqual([settings['website_url'], settings['brand']], [null, null]);
});

Then('the tenant settings read payout schedule {string}', async function (this: BddWorldInterface, schedule: string) {
    assert.strictEqual((await settingsOf(this))['payout_schedule'], schedule);
});

Then(
    'the latest {string} names {string} and snapshots the website, the brand as brand_* fields and payout schedule {string}',
    async function (eventType: string, fields: string, schedule: string) {
        const properties = await latest(eventType);
        assert.deepStrictEqual(properties['changed_fields'], fields.split(','));
        assert.deepStrictEqual(
            [
                properties['website_url'],
                properties['brand_logo_url'],
                properties['brand_primary_color'],
                properties['brand_font'],
                properties['payout_schedule']
            ],
            ['https://acme.com', 'https://cdn.acme.com/logo.png', '#1A2B3C', 'Inter', schedule]
        );
    }
);
