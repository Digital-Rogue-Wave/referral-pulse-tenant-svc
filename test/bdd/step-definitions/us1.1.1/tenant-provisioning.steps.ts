/**
 * Tenant provisioning by a Super Admin (US1.1.1).
 *
 * Keto is stubbed to allow by default (nock.setup.ts), so the seeded Owner of `default-tenant` acts as the
 * Super Admin; the refusal scenario uses a fresh user id each run, because Keto decisions are cached in Redis.
 * Every tenant this feature creates has a `bdd-prov-` slug and is removed before and after each scenario.
 */

import { After, Before, Given, Then, When } from '@cucumber/cucumber';
import assert from 'assert';
import { randomUUID } from 'crypto';

import { SideEffectService } from '../../../../src/common/side-effects/side-effect.service';
import { getTestApp } from '../../support/app.bootstrap';
import { BDD_STAFF_IDENTITY, makeActiveUserToken, makePlatformToken } from '../../support/jwt.helper';
import { denyKetoFor, setupLinksOf } from '../../support/nock.setup';
import { fixturesPrisma, purgeAuditRows } from '../../support/db.fixtures';
import type { BddWorldInterface } from '../../support/world';

const SLUG_PREFIX = 'bdd-prov-';
const RUN_ID = Date.now().toString(36);
const ADMIN_TENANT_ID = 'default-tenant';

/** The tenant the last successful creation returned; one per scenario. */
let createdTenant: { id: string; slug: string } | null = null;
/** Tenants created through the Ory sign-up hook in this scenario, in order. */
let signedUp: { status: number; tenantCreated: boolean; tenantId: string | null }[] = [];

async function removeProvisionedTenants(): Promise<void> {
    const tenants = await fixturesPrisma.tenant.findMany({ where: { slug: { startsWith: SLUG_PREFIX } }, select: { id: true } });
    const ids = tenants.map((t) => t.id);
    if (ids.length === 0) {
        return;
    }
    // Invitations, users, roles and verifications cascade with the tenant; the outbox and the audit trail don't.
    await fixturesPrisma.eventOutbox.deleteMany({ where: { tenantId: { in: ids } } });
    await purgeAuditRows(ids);
    await fixturesPrisma.tenant.deleteMany({ where: { id: { in: ids } } });
}

/** What was queued for notification-service: the setup link is a secret, so no table of ours holds it. */
let queuedEmails: string[] = [];
let stopRecording = (): void => undefined;

Before({ tags: '@tenant-provisioning' }, async function () {
    const sideEffects = getTestApp().get(SideEffectService);
    const original = sideEffects.createSqsSideEffect;
    queuedEmails = [];
    sideEffects.createSqsSideEffect = function (...args) {
        queuedEmails.push(JSON.stringify(args));
        return original.apply(sideEffects, args);
    };
    stopRecording = () => {
        sideEffects.createSqsSideEffect = original;
    };
    createdTenant = null;
    signedUp = [];
    await removeProvisionedTenants();
});

After({ tags: '@tenant-provisioning' }, async function () {
    stopRecording();
    await removeProvisionedTenants();
});

function newTenant(): { id: string; slug: string } {
    assert.ok(createdTenant, 'No tenant was created in this scenario');
    return createdTenant;
}

async function postTenant(world: BddWorldInterface, body: Record<string, string>): Promise<void> {
    assert.ok(world.currentToken, 'No token set — use a "Given I am signed in …" step first');
    world.response = await world
        .agent()
        .post('/api/platform/v1/tenants')
        .set('Authorization', `Bearer ${world.currentToken}`)
        .set('Idempotency-Key', `bdd-${randomUUID()}`)
        .send(body);
    if (world.response.status === 201) {
        const tenant = (world.response.body as { tenant: { id: string; slug: string } }).tenant;
        createdTenant = { id: tenant.id, slug: tenant.slug };
    }
}

// ─── Given ───────────────────────────────────────────────────────────────────

// E1 D17: a Super Admin signs in through the platform console and is never a tenant user.
Given('I am signed in as a Super Admin', function (this: BddWorldInterface) {
    this.currentToken = makePlatformToken();
});

Given('I am signed in as a tenant Owner without the platform grant', function (this: BddWorldInterface) {
    const userId = `user-bdd-${randomUUID()}`;
    denyKetoFor(`user:${userId}`);
    this.currentToken = makeActiveUserToken(ADMIN_TENANT_ID, userId);
});

// ─── When ────────────────────────────────────────────────────────────────────

When(
    /^I create the tenant "([^"]+)" in "([A-Z]{2})" for the owner "([^"]+)"$/,
    async function (this: BddWorldInterface, name: string, country: string, ownerEmail: string) {
        await postTenant(this, {
            company_name: name,
            slug: `${SLUG_PREFIX}${randomUUID().slice(0, 8)}`,
            owner_email: ownerEmail,
            billing_country: country
        });
    }
);

When('I create another tenant with the same slug for the owner {string}', async function (this: BddWorldInterface, ownerEmail: string) {
    const taken = newTenant().slug;
    await postTenant(this, { company_name: 'Acme Again', slug: taken, owner_email: ownerEmail, billing_country: 'DE' });
});

When(
    'I create the tenant {string} on plan {string} for the owner {string}, with neither country nor slug',
    async function (this: BddWorldInterface, name: string, plan: string, ownerEmail: string) {
        // The slug is derived from the name: a "bdd-prov" name keeps it under the feature's clean-up prefix.
        await postTenant(this, { company_name: `${name} ${RUN_ID}`, owner_email: ownerEmail, plan });
    }
);

Then('the new tenant is on plan {string} with no billing country, and tenant.created says so', async function (plan: string) {
    const row = await fixturesPrisma.tenant.findUniqueOrThrow({ where: { id: newTenant().id } });
    assert.ok(row.slug.startsWith(SLUG_PREFIX), `slug ${row.slug}`);
    assert.deepStrictEqual([row.plan, row.billingCountry], [plan, null]);
    const [created] = await fixturesPrisma.eventOutbox.findMany({ where: { tenantId: newTenant().id, eventType: 'tenant.created' } });
    const properties = (created!.payload as { properties: Record<string, unknown> }).properties;
    assert.deepStrictEqual([properties['plan'], properties['billing_country']], [plan, null]);
});

When(
    /^(?:a|another) company named "([^"]+)" signs up through the Ory sign-up hook( without a country)?$/,
    async function (this: BddWorldInterface, name: string, withoutCountry?: string) {
        // The run id keeps the name unique per run, so a leftover tenant from an earlier run never collides.
        const company = `${name} ${RUN_ID}`;
        const identityId = `kratos-bdd-prov-${randomUUID()}`;
        const traits = { email: `${identityId}@acme.com`, tenantName: company, ...(withoutCountry ? {} : { company: { country: 'fr' } }) };
        const response = await this.agent()
            .post('/api/v1/webhook/ory/signup')
            .set('x-ory-api-key', String(process.env['ORY_WEBHOOK_API_KEY']))
            .send({ identity: { id: identityId, traits } });
        const body = response.body as { tenant_created?: boolean; tenant_id?: string };
        signedUp.push({
            status: response.status,
            tenantCreated: response.status === 201 && body.tenant_created === true,
            tenantId: body.tenant_id ?? null
        });
    }
);

// ─── Then ────────────────────────────────────────────────────────────────────

Then('the response holds an active tenant {string}', function (this: BddWorldInterface, name: string) {
    const tenant = (this.response?.body as { tenant?: Record<string, unknown> }).tenant;
    assert.ok(tenant, `No tenant in the response: ${JSON.stringify(this.response?.body)}`);
    assert.strictEqual(tenant['name'], name);
    assert.strictEqual(tenant['status'], 'active');
    assert.ok(String(tenant['slug']).startsWith(SLUG_PREFIX));
});

Then('both sign-ups created a tenant', function () {
    assert.strictEqual(signedUp.length, 2);
    assert.ok(
        signedUp.every((s) => s.tenantCreated && s.tenantId),
        `Expected two created tenants, got ${JSON.stringify(signedUp)}`
    );
    assert.notStrictEqual(signedUp[0]!.tenantId, signedUp[1]!.tenantId);
});

Then("the second tenant's slug is the first one's plus a 6-character suffix", async function () {
    const [first, second] = await Promise.all(
        signedUp.map((s) => fixturesPrisma.tenant.findUniqueOrThrow({ where: { id: s.tenantId! }, select: { id: true, slug: true } }))
    );
    assert.strictEqual(second!.slug, `${first!.slug}-${second!.id.slice(-6).toLowerCase()}`);
});

Then(
    /^the new tenant row is on plan "([a-z]+)" in "([A-Z]{2})", region "([a-z0-9-]+)", retention (\d+) months$/,
    async function (plan: string, country: string, region: string, retention: string) {
        const row = await fixturesPrisma.tenant.findUniqueOrThrow({ where: { id: newTenant().id } });
        assert.deepStrictEqual(
            {
                plan: row.plan,
                billingCountry: row.billingCountry,
                dataRegion: row.dataRegion,
                retentionMonths: row.retentionMonths
            },
            { plan, billingCountry: country, dataRegion: region, retentionMonths: Number(retention) }
        );
    }
);

Then(
    /^"tenant\.created" is queued exactly once for the new tenant, keyed on its id, with plan "([a-z]+)" and billing country "([A-Z]{2})"$/,
    async function (plan: string, country: string) {
        const rows = await fixturesPrisma.eventOutbox.findMany({ where: { tenantId: newTenant().id, eventType: 'tenant.created' } });
        assert.strictEqual(rows.length, 1, `Expected one tenant.created outbox row, found ${rows.length}`);
        const row = rows[0] as unknown as { externalId: string; payload: { properties?: Record<string, unknown> } };
        assert.strictEqual(row.externalId, `tenant.created:${newTenant().id}`);
        assert.strictEqual(row.payload.properties?.['plan'], plan);
        assert.strictEqual(row.payload.properties?.['billing_country'], country);
    }
);

Then('that tenant.created names the Owner and the platform source', async function () {
    const [row] = await fixturesPrisma.eventOutbox.findMany({ where: { tenantId: newTenant().id, eventType: 'tenant.created' } });
    const [owner] = await fixturesPrisma.user.findMany({ where: { tenantId: newTenant().id } });
    const properties = (row!.payload as { properties: Record<string, unknown> }).properties;
    assert.deepStrictEqual([properties['owner_user_id'], properties['signup_source'], properties['website_url']], [owner!.id, 'platform', null]);
    const tenant = await fixturesPrisma.tenant.findUniqueOrThrow({ where: { id: newTenant().id }, select: { signupSource: true } });
    assert.strictEqual(tenant.signupSource, 'platform');
});

Then('the sign-up was refused with status {int}', function (status: number) {
    assert.strictEqual(signedUp.length, 1);
    assert.strictEqual(signedUp[0]!.status, status);
    assert.strictEqual(signedUp[0]!.tenantId, null);
});

Then('{string} is queued in the outbox for the new tenant', async function (eventType: string) {
    const rows = await fixturesPrisma.eventOutbox.count({ where: { tenantId: newTenant().id, eventType } });
    assert.strictEqual(rows, 1, `Expected one ${eventType} outbox row, found ${rows}`);
});

Then('the creation of the new tenant is audit-logged with the Super Admin as actor', async function () {
    const rows = await fixturesPrisma.auditLog.findMany({ where: { tenantId: newTenant().id, action: 'tenant.created' } });
    assert.strictEqual(rows.length, 1, `Expected one tenant.created audit row, found ${rows.length}`);
    assert.strictEqual(rows[0]!.actor, `super_admin:${BDD_STAFF_IDENTITY}`);
});

Then('no account and no setup link exist for {string}', async function (email: string) {
    assert.strictEqual(await fixturesPrisma.user.count({ where: { email } }), 0);
    assert.strictEqual(setupLinksOf(email).length, 0);
});

Then('the new tenant has exactly one user: the active {string} {string}, with an identity in Kratos', async function (role: string, email: string) {
    const users = await fixturesPrisma.user.findMany({ where: { tenantId: newTenant().id } });
    assert.deepStrictEqual(
        users.map((user) => [user.email, user.role, user.status, user.kratosIdentityId]),
        [[email, role, 'active', setupLinksOf(email)[0]?.identityId]]
    );
    assert.strictEqual(await fixturesPrisma.invitation.count({ where: { tenantId: newTenant().id } }), 0, 'The Owner was invited as a team member');
});

Then(
    'the response names the Owner {string}, whose link ends in 7 days, and holds no link and no secret',
    async function (this: BddWorldInterface, email: string) {
        const { tenant, owner } = this.response?.body as { tenant: Record<string, unknown>; owner: Record<string, string> };
        const user = await fixturesPrisma.user.findFirstOrThrow({ where: { tenantId: newTenant().id } });
        assert.deepStrictEqual([owner['owner_user_id'], owner['owner_email']], [user.id, email]);
        const days = (Date.parse(owner['setup_link_expires_at']!) - Date.now()) / 86_400_000;
        assert.ok(days > 6.9 && days <= 7, `The link ends in ${days} days`);
        assert.ok(!('widget_token_secret' in tenant), 'tenant.widget_token_secret leaked');
        assert.ok(!JSON.stringify(this.response?.body).includes(setupLinksOf(email)[0]!.link), 'The setup link is in the response');
    }
);

Then('Kratos made {int} setup link(s) of 7 days for {string}, each queued as an account-setup email', function (count: number, email: string) {
    const links = setupLinksOf(email);
    assert.deepStrictEqual(
        links.map(({ expiresIn }) => expiresIn),
        Array.from({ length: count }, () => '168h')
    );
    for (const { link } of links) {
        const mail = queuedEmails.find((payload) => payload.includes(link));
        assert.ok(
            mail?.includes('account-setup-email') && mail.includes(email),
            `No account-setup email carries ${link}: ${queuedEmails.join('\n')}`
        );
    }
});

When('I resend the setup link of the new tenant', async function (this: BddWorldInterface) {
    this.response = await this.agent()
        .post(`/api/platform/v1/tenants/${newTenant().id}/resend-setup-link`)
        .set('Authorization', `Bearer ${this.currentToken}`)
        .set('Idempotency-Key', `bdd-${randomUUID()}`);
});
