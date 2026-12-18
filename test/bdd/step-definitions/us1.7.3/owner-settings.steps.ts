/**
 * US1.7.3 — the tenant record (GET /v1/tenant) and the tenant settings (PATCH /v1/tenant/settings, v5.2 API §3.17).
 * Reuses the signed-up company of `common/billing-plan.steps.ts`, the settings PATCH of `common/owner-settings.steps.ts`
 * and defines the Owner's Keto and token steps (moved from the removed `us1.6.4`); what is announced is read from the real outbox, what is audited from `audit_log`.
 */

import { CreateBucketCommand, S3Client } from '@aws-sdk/client-s3';
import { After, Before, Given, Then, When } from '@cucumber/cucumber';
import { ConfigService } from '@nestjs/config';
import assert from 'assert';
import { randomUUID } from 'crypto';

import { ALL_PERMISSIONS, ROLE_GRANTS } from '../../../../src/common/auth/authz/permission-catalog';
import { RoleEnum } from '../../../../src/common/enums/role.enum';
import type { AllConfigType } from '../../../../src/config/config.type';
import { getTestApp } from '../../support/app.bootstrap';
import { clearKetoTuples, ketoChecksFor, setKetoTuples } from '../../support/nock.setup';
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
            'privacy_notice_url',
            'reporting_currency',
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
            privacy_notice_url: null,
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
            privacy_notice_url: null,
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

// ─── v5.3: website, brand and payout schedule (R-ACT-08: the payout schedule needs a recent sign-in) ──

When('I change the payout schedule to {string}', async function (this: BddWorldInterface, schedule: string) {
    this.response = await patchSettings(this, { payout_schedule: schedule });
});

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

// ─── v5.5: privacy notice, reporting currency, logo ──

Then('the settings and the tenant record read privacy notice {string}', async function (this: BddWorldInterface, url: string) {
    const record = await this.agent().get('/api/v1/tenant').set('Authorization', `Bearer ${this.currentToken}`);
    assert.deepStrictEqual(
        [(await settingsOf(this))['privacy_notice_url'], (record.body as Record<string, unknown>)['privacy_notice_url']],
        [url, url]
    );
});

Then('the latest tenant.settings_updated carries privacy notice {string}', async function (url: string) {
    const properties = await latest('tenant.settings_updated');
    assert.deepStrictEqual([properties['changed_fields'], properties['privacy_notice_url']], [['privacy_notice_url'], url]);
});

/** The test bucket is ours alone: nothing else creates it in LocalStack. */
Before({ tags: '@logo-upload' }, async function () {
    const { region, endpoint, accessKeyId, secretAccessKey, s3 } = getTestApp()
        .get<ConfigService<AllConfigType>>(ConfigService)
        .getOrThrow('aws', { infer: true });
    const client = new S3Client({
        region,
        endpoint,
        credentials: { accessKeyId: accessKeyId ?? 'test', secretAccessKey: secretAccessKey ?? 'test' },
        forcePathStyle: true
    });
    await client
        .send(new CreateBucketCommand({ Bucket: s3.bucketName, CreateBucketConfiguration: { LocationConstraint: region } }))
        .catch((error: Error) => assert.strictEqual(error.name, 'BucketAlreadyOwnedByYou', error.message));
    client.destroy();
});

let upload: { upload_url: string; public_url: string; expires_at: string } | null = null;

When('I ask to upload a {string} logo of {int} bytes', async function (this: BddWorldInterface, contentType: string, sizeBytes: number) {
    this.response = await this.agent()
        .post('/api/v1/tenant/brand/logo-upload')
        .set('Authorization', `Bearer ${this.currentToken}`)
        .set('Idempotency-Key', `bdd-logo-${randomUUID()}`)
        .send({ content_type: contentType, size_bytes: sizeBytes });
    upload = this.response.status === 200 ? (this.response.body as typeof upload) : null;
});

Then('I get an upload URL valid 5 minutes and the address the logo will have', function () {
    assert.ok(upload, 'No upload URL');
    const minutes = (Date.parse(upload.expires_at) - Date.now()) / 60_000;
    assert.ok(minutes > 4.9 && minutes <= 5, `Valid ${minutes} minutes`);
    assert.ok(new URL(upload.upload_url).searchParams.get('X-Amz-Expires') === '300', upload.upload_url);
    assert.match(upload.public_url, new RegExp(`/tenants/${theCompany().tenantId}/brand/[0-9a-z]{26}\\.(svg|png|jpg)$`));
});

Then('that URL is signed for this file type and size only', function () {
    // LocalStack does not enforce the signature, S3 does: what is signed is what can be checked here.
    assert.strictEqual(new URL(upload!.upload_url).searchParams.get('X-Amz-SignedHeaders'), 'content-length;content-type;host');
});

When('I upload this SVG there:', async function (svg: string) {
    const sent = await fetch(upload!.upload_url, { method: 'PUT', headers: { 'Content-Type': 'image/svg+xml' }, body: svg });
    assert.strictEqual(sent.status, 200, await sent.text());
});

When('I set that address as my logo', async function (this: BddWorldInterface) {
    this.response = await patchSettings(this, { brand: { logo_url: upload!.public_url } });
});

Then('the published logo is the drawing without its script', async function () {
    // The public address is the CDN's; the same path in the bucket is what it serves.
    const inBucket = upload!.upload_url.split('/tenants/')[0]! + new URL(upload!.public_url).pathname;
    const published = await (await fetch(inBucket)).text();
    assert.ok(published.includes('<circle'), published);
    assert.ok(!/script|onload/i.test(published), published);
});
