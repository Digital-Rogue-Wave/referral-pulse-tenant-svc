/**
 * US1.1.1 — self-service signup, v5.3 `POST /v1/signup` (API §2, Product Spec R-ACT-08). The Kratos registration flow
 * is stood in for (nock on the public and admin APIs). Each run uses fresh addresses and a fresh client IP, since the
 * rate-limit windows live in the real Redis for an hour. Tenants and users the scenario creates are removed afterwards.
 */

import { After, Given, Then, When } from '@cucumber/cucumber';
import assert from 'assert';
import nock from 'nock';
import { ulid } from 'ulid';

import { cleanupTenant, fixturesPrisma } from '../../support/db.fixtures';
import type { BddWorldInterface } from '../../support/world';

const KRATOS_PUBLIC = 'http://localhost:4433';
const KRATOS_ADMIN = 'http://localhost:4434';
const DAY_MS = 24 * 60 * 60 * 1000;

interface Scene {
    run: string;
    clientIp: string;
    identities: Map<string, string>;
    registrations: Array<Record<string, unknown>>;
    sessionsEnded: string[];
    statuses: number[];
}

let scene: Scene | null = null;

function theScene(): Scene {
    scene ??= {
        run: ulid().toLowerCase(),
        clientIp: `198.51.100.${Math.floor(Math.random() * 250) + 1}`,
        identities: new Map(),
        registrations: [],
        sessionsEnded: [],
        statuses: []
    };
    return scene;
}

/** The feature's address, made unique to this run. */
const address = (email: string): string => `${theScene().run}-${email}`;

After({ tags: '@signup' }, async function () {
    if (scene) {
        const emails = [...scene.identities.keys()];
        const users = await fixturesPrisma.user.findMany({ where: { email: { in: emails } }, select: { id: true, tenantId: true } });
        await fixturesPrisma.userRole.deleteMany({ where: { userId: { in: users.map((user) => user.id) } } });
        await fixturesPrisma.user.deleteMany({ where: { id: { in: users.map((user) => user.id) } } });
        for (const tenantId of new Set(users.map((user) => user.tenantId))) {
            await cleanupTenant(tenantId);
        }
    }
    scene = null;
});

/** Kratos' registration flow init, answered for this run's address only (the submit decides the outcome). */
function stubRegistration(email: string, answer: (body: Record<string, unknown>) => [number, object]): void {
    const flowId = `flow-${ulid().toLowerCase()}`;
    nock(KRATOS_PUBLIC).get('/self-service/registration/api').reply(200, { id: flowId });
    nock(KRATOS_PUBLIC)
        .post('/self-service/registration', (body: Record<string, unknown>) => (body['traits'] as { email?: string })?.email === email)
        .query({ flow: flowId })
        .reply((_uri, body) => {
            theScene().registrations.push(body as Record<string, unknown>);
            return answer(body as Record<string, unknown>);
        });
}

async function signUp(world: BddWorldInterface, email: string, company: string, website: string, extra: object = {}): Promise<void> {
    world.response = await world
        .agent()
        .post('/api/v1/signup')
        .set('X-Forwarded-For', theScene().clientIp)
        .send({ email: address(email), password: 'a-long-password', company_name: company, website_url: website, ...extra });
    theScene().statuses.push(world.response.status);
}

async function tenantNamed(name: string) {
    return fixturesPrisma.tenant.findFirst({ where: { name, users: { some: { email: { in: [...theScene().identities.keys()] } } } } });
}

// ─── Given / When ────────────────────────────────────────────────────────────

Given('Kratos accepts the registration of {string} as a new identity', function (email: string) {
    const identityId = `kratos-signup-${ulid().toLowerCase()}`;
    const sessionId = `sess-${ulid().toLowerCase()}`;
    theScene().identities.set(address(email), identityId);
    stubRegistration(address(email), () => [200, { identity: { id: identityId }, session: { id: sessionId } }]);
    nock(KRATOS_ADMIN)
        .delete(`/admin/sessions/${sessionId}`)
        .reply(() => {
            theScene().sessionsEnded.push(sessionId);
            return [204];
        });
});

Given('Kratos answers that {string} exists already', function (email: string) {
    theScene().identities.set(address(email), '');
    stubRegistration(address(email), () => [
        400,
        { ui: { messages: [{ id: 4000007, text: 'An account with the same identifier (email, phone, username, ...) exists already.' }] } }
    ]);
});

Given('Kratos refuses the password of {string} as too short', function (email: string) {
    theScene().identities.set(address(email), '');
    stubRegistration(address(email), () => [
        400,
        {
            ui: {
                nodes: [
                    {
                        attributes: { name: 'password' },
                        messages: [{ id: 4000032, text: 'The password must be at least 6 characters long, but got 1.' }]
                    }
                ]
            }
        }
    ]);
});

Given(/^"([^"]+)" signs up for "([^"]+)" at "([^"]+)"$/, async function (this: BddWorldInterface, email: string, company: string, website: string) {
    await signUp(this, email, company, website);
});

When(
    /^"([^"]+)" signs up for "([^"]+)" at "([^"]+)" with a billing country "([A-Z]{2})"$/,
    async function (this: BddWorldInterface, email: string, company: string, website: string, country: string) {
        await signUp(this, email, company, website, { billing_country: country });
    }
);

When(/^"([^"]+)" signs up (\d+) more times$/, async function (this: BddWorldInterface, email: string, times: string) {
    theScene().statuses = [];
    for (let attempt = 0; attempt < Number(times); attempt++) {
        await signUp(this, email, 'Again', 'https://again.test');
    }
});

// ─── Then ────────────────────────────────────────────────────────────────────

Then('Kratos registered {string} with the password and the company traits, and its session was ended', function (email: string) {
    assert.deepStrictEqual(theScene().registrations, [
        {
            method: 'password',
            password: 'a-long-password',
            traits: { company: { name: 'Acme Signup', website: 'https://acme.test' }, email: address(email) }
        }
    ]);
    assert.strictEqual(theScene().sessionsEnded.length, 1);
});

Then(
    /^the tenant "([^"]+)" is on a 14-day trial with the website "([^"]+)", no billing country, signed up self-service$/,
    async function (name: string, website: string) {
        const tenant = await tenantNamed(name);
        assert.ok(tenant, `No tenant ${name}`);
        const trialDays = (tenant.trialEndsAt.getTime() - (tenant.trialStartedAt ?? tenant.createdAt).getTime()) / DAY_MS;
        assert.deepStrictEqual(
            [Math.round(trialDays), tenant.websiteUrl, tenant.billingCountry, tenant.signupSource, tenant.planState, tenant.cardOnFileAt],
            [14, website, null, 'self_service', 'ok', null]
        );
    }
);

Then('its Owner is {string}, bound to the new Kratos identity', async function (email: string) {
    const owner = await fixturesPrisma.user.findFirst({
        where: { email: address(email) },
        select: { role: true, status: true, kratosIdentityId: true }
    });
    assert.deepStrictEqual(owner, { role: 'owner', status: 'active', kratosIdentityId: theScene().identities.get(address(email)) });
});

Then('tenant.created is in the outbox for it, naming its Owner, the website and the self-service source', async function () {
    const owner = await fixturesPrisma.user.findFirstOrThrow({ where: { email: { in: [...theScene().identities.keys()] } } });
    const rows = await fixturesPrisma.eventOutbox.findMany({ where: { tenantId: owner.tenantId, eventType: 'tenant.created' } });
    assert.strictEqual(rows.length, 1);
    const properties = (rows[0]!.payload as { properties: Record<string, unknown> }).properties;
    assert.deepStrictEqual(
        [properties['owner_user_id'], properties['website_url'], properties['signup_source']],
        [owner.id, 'https://acme.test', 'self_service']
    );
});

Then('Kratos was asked to register only once', function () {
    assert.strictEqual(theScene().registrations.length, 1);
});

Then('there is no tenant {string}', async function (name: string) {
    assert.strictEqual(await fixturesPrisma.tenant.count({ where: { name } }), 0);
});

Then('a sign-in reminder for the Owner {string} is in the outbox, with ids only', async function (email: string) {
    const owner = await fixturesPrisma.user.findFirstOrThrow({ where: { email: address(email) } });
    const rows = await fixturesPrisma.eventOutbox.findMany({ where: { tenantId: owner.tenantId, eventType: 'user.signin_reminder_requested' } });
    assert.strictEqual(rows.length, 1);
    const properties = (rows[0]!.payload as { properties: Record<string, unknown> }).properties;
    assert.deepStrictEqual(Object.keys(properties).sort(), ['requested_at', 'tenant_id', 'user_id']);
    assert.deepStrictEqual([properties['user_id'], properties['tenant_id']], [owner.id, owner.tenantId]);
});

Then('the response names the field {string}', function (this: BddWorldInterface, field: string) {
    const error = (this.response!.body as { error?: { param?: string } }).error;
    assert.strictEqual(error?.param, field, JSON.stringify(this.response!.body));
});

Then('every answer was 202', function () {
    assert.deepStrictEqual(
        theScene().statuses,
        theScene().statuses.map(() => 202)
    );
});
