/**
 * US1.8.2 — the Stripe-hosted portal and the Stripe references on `tenants`. The portal goes through the real
 * `StripeService` over an offline Stripe SDK (`stripe.fake.ts`): what the Owner is offered is read from the portal
 * configuration it derived. Stripe's webhooks are signed for real and posted to the public endpoint.
 */

import { Before, Then, When, Given } from '@cucumber/cucumber';
import assert from 'assert';
import { ulid } from 'ulid';

import { ROLE_GRANTS } from '../../../../src/common/auth/authz/permission-catalog';
import type { RoleEnum } from '../../../../src/common/enums/role.enum';
import { ensureMember, fixturesPrisma } from '../../support/db.fixtures';
import { makeActiveUserToken } from '../../support/jwt.helper';
import { setKetoTuples } from '../../support/nock.setup';
import { BDD_PRICE_BY_PLAN, BDD_STRIPE_WEBHOOK_SECRET, resetStripePortal, stripePortal, stripeSdk } from '../../support/stripe.fake';
import type { BddWorldInterface } from '../../support/world';
import { theCompany } from '../common/billing-plan.steps';
import { subscriptionOf } from '../common/billing-subscription.steps';

const PORTAL = '/api/v1/billing/portal-session';
const customerOf = (tenantId: string): string => `cus_bdd_${tenantId}`;

Before({ tags: '@us-1.8.2' }, function () {
    resetStripePortal();
});

async function openPortal(world: BddWorldInterface, token: string) {
    return world.agent().post(PORTAL).set('Authorization', `Bearer ${token}`).set('Idempotency-Key', `bdd-${ulid()}`);
}

async function addMember(tenantId: string, role: RoleEnum): Promise<string> {
    const userId = ulid();
    const email = `us182-${userId.toLowerCase()}@acme.com`;
    await ensureMember({ tenantId, userId, kratosIdentityId: `kratos-us182-${userId.toLowerCase()}`, email, role });
    setKetoTuples(`user:${userId}`, tenantId, ROLE_GRANTS[role]);
    return userId;
}

// ─── Given ───────────────────────────────────────────────────────────────────

Given('that company has {int} seats in use', async function (seats: number) {
    const { tenantId } = theCompany();
    const used = await fixturesPrisma.user.count({ where: { tenantId, deletedAt: null } });
    for (let i = used; i < seats; i++) {
        await addMember(tenantId, 'viewer' as RoleEnum);
    }
});

// ─── When ────────────────────────────────────────────────────────────────────

When('I open the billing portal twice', async function (this: BddWorldInterface) {
    const responses = [await openPortal(this, this.currentToken!), await openPortal(this, this.currentToken!)];
    (this as unknown as { portalResponses: typeof responses }).portalResponses = responses;
});

When("Stripe reports that company's {string} checkout completed", async function (this: BddWorldInterface, plan: string) {
    const { tenantId, ownerUserId } = theCompany();
    const payload = JSON.stringify({
        id: `evt_bdd_us182_checkout_${tenantId}`,
        object: 'event',
        type: 'checkout.session.completed',
        created: Math.floor(Date.now() / 1000) - 60,
        data: {
            object: {
                id: `cs_bdd_${tenantId}`,
                object: 'checkout.session',
                mode: 'subscription',
                customer: customerOf(tenantId),
                subscription: subscriptionOf(tenantId),
                payment_intent: null,
                metadata: { tenantId, planId: plan, userId: ownerUserId }
            }
        }
    });
    this.response = await this.agent()
        .post('/api/webhooks/stripe')
        .set('Content-Type', 'application/json')
        .set('stripe-signature', stripeSdk.webhooks.generateTestHeaderString({ payload, secret: BDD_STRIPE_WEBHOOK_SECRET }))
        .send(payload);
    assert.strictEqual(this.response.status, 200, `Stripe webhook refused: ${JSON.stringify(this.response.body)}`);
    assert.ok(BDD_PRICE_BY_PLAN[plan], `No BDD price for ${plan}`);
});

// ─── Then ────────────────────────────────────────────────────────────────────

Then('each time I get a new Stripe-hosted portal URL that no cache may keep', function (this: BddWorldInterface) {
    const responses = (this as unknown as { portalResponses: { status: number; body: unknown; headers: Record<string, string> }[] }).portalResponses;
    const urls = responses.map((response) => {
        assert.strictEqual(response.status, 200, JSON.stringify(response.body));
        assert.strictEqual(response.headers['cache-control'], 'no-store');
        const url = (response.body as { url: string }).url;
        assert.match(url, /^https:\/\/billing\.stripe\.com\/p\/session\//);
        return url;
    });
    assert.notStrictEqual(urls[0], urls[1], 'A second call must open a new portal session');
    assert.deepStrictEqual(
        stripePortal.sessions.map((s) => s.customer),
        [customerOf(theCompany().tenantId), customerOf(theCompany().tenantId)]
    );
});

Then(
    /^only the Owner may open the portal: "(\w+)", "(\w+)" and "(\w+)" get 403$/,
    async function (this: BddWorldInterface, first: string, second: string, third: string) {
        const { tenantId } = theCompany();
        for (const role of [first, second, third] as RoleEnum[]) {
            const userId = await addMember(tenantId, role);
            const response = await openPortal(this, makeActiveUserToken(tenantId, userId, [...ROLE_GRANTS[role]]));
            assert.strictEqual(response.status, 403, `${role}: ${JSON.stringify(response.body)}`);
        }
    }
);

// v5.3 DB Model §3 `tenants.card_on_file_at` is when the card was added (from the Stripe webhook), not card data.
Then('no table of tenant-service has a card data column', async function () {
    const columns = await fixturesPrisma.$queryRaw<{ column: string }[]>`
        SELECT table_name || '.' || column_name AS column FROM information_schema.columns
        WHERE table_schema = 'public' AND column_name ~* '(card|cvc|cvv|last4|exp_month|exp_year|payment_method)'
            AND (table_name, column_name) <> ('tenants', 'card_on_file_at')`;
    assert.deepStrictEqual(columns, []);
});

Then(
    /^that company's tenant row is on plan "(\w+)" with its Stripe customer and (subscription|no subscription)$/,
    async function (plan: string, subscription: string) {
        const { tenantId } = theCompany();
        const tenant = await fixturesPrisma.tenant.findUniqueOrThrow({
            where: { id: tenantId },
            select: { plan: true, stripeCustomerId: true, stripeSubscriptionId: true }
        });
        assert.deepStrictEqual(tenant, {
            plan,
            stripeCustomerId: customerOf(tenantId),
            stripeSubscriptionId: subscription === 'subscription' ? subscriptionOf(tenantId) : null
        });
    }
);

Then(/^the portal offers "([^"]+)" (?:with no headline|with the headline "([^"]+)")$/, async function (plans: string, headline: string | undefined) {
    const last = stripePortal.sessions.at(-1);
    assert.ok(last, 'No portal session was opened');
    const configuration = stripePortal.configurations.find((c) => c.id === last.configuration);
    assert.ok(configuration, `The session used ${last.configuration}, which this run did not derive`);
    const update = configuration.params.features.subscription_update!;
    const offered = (update.products ?? []).flatMap((p) => p.prices);
    // The prices the plan catalogue names for these plans, in the order the portal lists them.
    const names = plans.split(', ');
    const catalogue = await fixturesPrisma.plan.findMany({
        where: { tenantId: null, name: { in: names } },
        select: { name: true, stripePriceId: true }
    });
    const expected = names.map((name) => catalogue.find((p) => p.name === name)?.stripePriceId);
    assert.deepStrictEqual(offered, expected);
    assert.strictEqual(update.enabled, true);
    // The account's default has no headline, so none is set (Stripe takes '' as no headline).
    assert.strictEqual(configuration.params.business_profile?.headline ?? '', headline ?? '');
});
