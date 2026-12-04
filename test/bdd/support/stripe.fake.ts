/**
 * Fake StripeService for BDD.
 *
 * Stripe is a third-party external dependency reached over the network. The Stripe SDK's
 * default transport (fetch/undici) is not interceptable by nock, so instead of mocking HTTP
 * we override the StripeService provider at the test boundary with deterministic responses.
 * Webhook signatures are verified for real with the SDK (no network) and a BDD-only secret.
 * Only the methods exercised by the billing scenarios are implemented.
 */

import Stripe from 'stripe';

import { DateService } from '../../../src/common/helper/date.service';
import { StripeService } from '../../../src/features/billing/stripe.service';

type FakeStripe = Pick<
    StripeService,
    | 'createSubscriptionCheckoutSession'
    | 'constructWebhookEvent'
    | 'resolvePlanFromSubscription'
    | 'getSubscription'
    | 'listInvoicesForCustomer'
    | 'createPortalSession'
>;

/** BDD price ids, one per plan, so a subscription event can name the plan it moved to. */
export const BDD_PRICE_BY_PLAN: Record<string, string> = { Starter: 'price_bdd_starter', Growth: 'price_bdd_growth', Scale: 'price_bdd_scale' };

/**
 * Invoices as Stripe's API returns them (amounts in cents). Read by the real `StripeService` mapping below, so
 * the BDD proves our shape, not the fake's. A scenario sets them; reset before each scenario.
 */
export const stripeInvoices = { list: [] as Array<Record<string, unknown>> };

const offlineStripeSdk = {
    invoices: {
        list: async (params: { limit: number }) => ({
            has_more: stripeInvoices.list.length > params.limit,
            data: stripeInvoices.list.slice(0, params.limit)
        })
    }
};
/**
 * The Stripe account's portal as the real `StripeService` drives it (US1.8.2): the account's default configuration,
 * the configurations derived from it, and the sessions opened. A scenario reads what the Owner was offered here.
 */
export const stripePortal = {
    defaultConfiguration: {
        id: 'bpc_bdd_default',
        updated: 1_700_000_000,
        is_default: true,
        business_profile: { headline: null, privacy_policy_url: null, terms_of_service_url: null },
        default_return_url: null,
        features: {
            customer_update: { enabled: true, allowed_updates: ['email', 'address'] },
            invoice_history: { enabled: true },
            payment_method_update: { enabled: true },
            subscription_cancel: {
                enabled: true,
                mode: 'at_period_end',
                proration_behavior: 'none',
                cancellation_reason: { enabled: false, options: [] }
            },
            subscription_update: { enabled: false, default_allowed_updates: [], products: [], proration_behavior: 'create_prorations' }
        }
    } as Record<string, unknown> | null,
    configurations: [] as Array<{ id: string; params: Stripe.BillingPortal.ConfigurationCreateParams }>,
    sessions: [] as Array<{ customer: string; configuration: string; url: string }>
};
const portalCache = new Map<string, unknown>();

/** Called before each scenario: a fresh account, nothing derived or cached yet. */
export function resetStripePortal(): void {
    stripePortal.configurations.length = 0;
    stripePortal.sessions.length = 0;
    portalCache.clear();
}

const offlinePortalSdk = {
    billingPortal: {
        configurations: {
            list: async () => ({ data: stripePortal.defaultConfiguration ? [stripePortal.defaultConfiguration] : [] }),
            create: async (params: Stripe.BillingPortal.ConfigurationCreateParams) => {
                const id = `bpc_bdd_${stripePortal.configurations.length + 1}`;
                stripePortal.configurations.push({ id, params });
                return { id };
            }
        },
        sessions: {
            create: async (params: { customer: string; configuration: string }) => {
                // Stripe issues a new URL for every session; the counter stands in for its random part.
                const url = `https://billing.stripe.com/p/session/test_bdd_${stripePortal.sessions.length + 1}`;
                stripePortal.sessions.push({ customer: params.customer, configuration: params.configuration, url });
                return { url };
            }
        }
    }
};
const memoryRedis = {
    get: async (key: string) => portalCache.get(key),
    set: async (key: string, value: unknown) => void portalCache.set(key, value)
};
const offlineConfig = { get: (key: string) => (key === 'stripeConfig.portalReturnUrl' ? process.env.STRIPE_PORTAL_RETURN_URL : undefined) };
const noRequestKey = { getIdempotencyKey: () => undefined };

const silentLogger = { setContext() {}, log() {}, warn() {}, error() {}, debug() {} };
/** The real StripeService over an offline SDK: the invoice reads and the portal are routed to it. */
const realStripe = new StripeService(offlineConfig as never, silentLogger as never, new DateService(), noRequestKey as never, memoryRedis as never);
Object.assign(realStripe, { client: { ...offlineStripeSdk, ...offlinePortalSdk } });

/** Signs BDD webhook payloads; never a real Stripe secret. */
export const BDD_STRIPE_WEBHOOK_SECRET = 'whsec_bdd_only_not_a_real_secret';
export const stripeSdk = new Stripe('sk_test_bdd_offline');

export const fakeStripeService: FakeStripe = {
    async createSubscriptionCheckoutSession() {
        return { id: 'cs_bdd_test', url: 'https://checkout.stripe.com/pay/cs_bdd_test' };
    },

    constructWebhookEvent(payload: Buffer | string, signature: string) {
        return stripeSdk.webhooks.constructEvent(payload, signature, BDD_STRIPE_WEBHOOK_SECRET);
    },

    resolvePlanFromSubscription(subscription: Stripe.Subscription) {
        const priceId = subscription.items?.data?.[0]?.price?.id;
        const plan = Object.entries(BDD_PRICE_BY_PLAN).find(([, id]) => id === priceId)?.[0];
        return (plan ?? null) as never;
    },

    async getSubscription(id: string) {
        return { id, object: 'subscription', items: { data: [] } } as unknown as Stripe.Subscription;
    },

    listInvoicesForCustomer(customerId, page) {
        return realStripe.listInvoicesForCustomer(customerId, page);
    },

    createPortalSession(customerId, offer) {
        return realStripe.createPortalSession(customerId, offer);
    }
};
