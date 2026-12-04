import { ConfigService } from '@nestjs/config';
import { mock, MockProxy } from 'jest-mock-extended';

import { BillingPlanEnum } from '@common/enums/billing.enum';
import { DateService } from '@common/helper/date.service';
import { AppLoggerService } from '@common/logging/app-logger.service';
import { TenantContextService } from '@common/tenant-aware/tenant-context.service';
import { RedisService } from '@common/redis/redis.service';

import { StripeService } from './stripe.service';

const CONFIG: Record<string, unknown> = {
    'stripeConfig.secretKey': 'sk_test_x',
    'stripeConfig.successUrl': 'https://app.example/success',
    'stripeConfig.cancelUrl': 'https://app.example/cancel',
    'stripeConfig.automaticTax': true,
    'stripeConfig.portalReturnUrl': 'https://app.example/billing',
    stripeConfig: { starterPriceId: 'price_starter', growthPriceId: 'price_growth', scalePriceId: 'price_scale' }
};

/** The account's default portal configuration, as Stripe returns it (the fields the derivation reads). */
const DEFAULT_PORTAL = {
    id: 'bpc_default',
    updated: 1_800_000_000,
    is_default: true,
    default_return_url: null,
    business_profile: { headline: null, privacy_policy_url: 'https://acme.example/privacy', terms_of_service_url: null },
    features: {
        customer_update: { enabled: true, allowed_updates: ['address', 'tax_id'] },
        invoice_history: { enabled: true },
        payment_method_update: { enabled: true, payment_method_configuration: null },
        subscription_cancel: {
            enabled: true,
            mode: 'at_period_end',
            proration_behavior: 'none',
            cancellation_reason: { enabled: false, options: [] }
        },
        subscription_update: {
            enabled: false,
            default_allowed_updates: [],
            products: [],
            proration_behavior: 'create_prorations',
            billing_cycle_anchor: null
        }
    }
};

describe('StripeService', () => {
    let context: MockProxy<TenantContextService>;
    let stripe: {
        checkout: { sessions: { create: jest.Mock } };
        subscriptions: { retrieve: jest.Mock; update: jest.Mock; cancel: jest.Mock };
        invoices: { list: jest.Mock };
        billingPortal: { sessions: { create: jest.Mock }; configurations: { list: jest.Mock; create: jest.Mock } };
    };
    let redis: MockProxy<RedisService>;
    let service: StripeService;

    beforeEach(() => {
        const config = mock<ConfigService>();
        config.get.mockImplementation((key: string) => CONFIG[key]);
        context = mock<TenantContextService>();
        context.getIdempotencyKey.mockReturnValue('req-key-1');
        stripe = {
            checkout: { sessions: { create: jest.fn().mockResolvedValue({ id: 'cs_1', url: 'https://checkout.stripe.com/x' }) } },
            subscriptions: {
                retrieve: jest.fn().mockResolvedValue({ id: 'sub_1', status: 'active', items: { data: [{ id: 'si_1' }] } }),
                update: jest.fn().mockResolvedValue({ items: { data: [] } }),
                cancel: jest.fn()
            },
            invoices: { list: jest.fn().mockResolvedValue({ data: [], has_more: true }) },
            billingPortal: {
                sessions: { create: jest.fn().mockResolvedValue({ url: 'https://billing.stripe.com/p/x' }) },
                configurations: {
                    list: jest.fn().mockResolvedValue({ data: [DEFAULT_PORTAL] }),
                    create: jest.fn().mockResolvedValue({ id: 'bpc_offer_1' })
                }
            }
        };
        redis = mock<RedisService>();
        redis.get.mockResolvedValue(undefined);
        service = new StripeService(config as never, mock<AppLoggerService>(), mock<DateService>(), context, redis);
        Object.assign(service, { client: stripe });
    });

    describe('which plan a Stripe subscription is on (US1.8.1 F1)', () => {
        const subscription = (priceId: string) => ({ items: { data: [{ price: { id: priceId } }] } }) as never;

        it('maps each configured price to its plan, Scale included', () => {
            expect(service.resolvePlanFromSubscription(subscription('price_scale'))).toBe(BillingPlanEnum.SCALE);
            expect(service.resolvePlanFromSubscription(subscription('price_growth'))).toBe(BillingPlanEnum.GROWTH);
        });

        it('knows no plan for a price nobody configured', () => {
            expect(service.resolvePlanFromSubscription(subscription('price_unknown'))).toBeNull();
        });
    });

    describe('checkout', () => {
        it('reuses the tenant’s Stripe customer and tags the subscription with the tenant', async () => {
            await service.createSubscriptionCheckoutSession({ tenantId: 't1', plan: BillingPlanEnum.STARTER, customerId: 'cus_1' });

            const [params] = stripe.checkout.sessions.create.mock.calls[0]!;
            expect(params).toMatchObject({
                customer: 'cus_1',
                client_reference_id: 't1',
                subscription_data: { metadata: { tenantId: 't1' } },
                line_items: [{ price: 'price_starter', quantity: 1 }]
            });
        });

        it('collects the billing address and tax ids and computes tax when Stripe Tax is on', async () => {
            await service.createSubscriptionCheckoutSession({ tenantId: 't1', plan: BillingPlanEnum.STARTER, customerId: 'cus_1' });

            expect(stripe.checkout.sessions.create.mock.calls[0]![0]).toMatchObject({
                automatic_tax: { enabled: true },
                tax_id_collection: { enabled: true },
                billing_address_collection: 'required',
                customer_update: { address: 'auto', name: 'auto' }
            });
        });

        it('sends an idempotency key derived from the request’s own Idempotency-Key', async () => {
            await service.createSubscriptionCheckoutSession({ tenantId: 't1', plan: BillingPlanEnum.STARTER });

            expect(stripe.checkout.sessions.create.mock.calls[0]![1]).toEqual({ idempotencyKey: 'checkout:t1:Starter:req-key-1' });
        });

        it('sends no key outside a request, leaving retries to the SDK', async () => {
            context.getIdempotencyKey.mockReturnValue(undefined);

            await service.createSubscriptionCheckoutSession({ tenantId: 't1', plan: BillingPlanEnum.STARTER });

            expect(stripe.checkout.sessions.create.mock.calls[0]![1]).toBeUndefined();
        });
    });

    it('does not cancel a subscription that already ended', async () => {
        stripe.subscriptions.retrieve.mockResolvedValue({ status: 'canceled' });

        await service.cancelSubscriptionNow('sub_1');

        expect(stripe.subscriptions.cancel).not.toHaveBeenCalled();
    });

    it('pages invoices with Stripe’s cursors', async () => {
        const page = await service.listInvoicesForCustomer('cus_1', { limit: 25, startingAfter: 'in_9' });

        expect(stripe.invoices.list).toHaveBeenCalledWith({ customer: 'cus_1', limit: 25, starting_after: 'in_9' });
        expect(page.hasMore).toBe(true);
    });

    describe('the Customer Portal (US1.8.2)', () => {
        const OFFER = {
            prices: [
                { plan: 'Growth', product: 'prod_growth', price: 'price_growth' },
                { plan: 'Scale', product: 'prod_scale', price: 'price_scale' }
            ],
            headline: 'Starter is below what you use now: seats'
        };

        it('opens a session on the default configuration narrowed to the offered plans, returning to the dashboard', async () => {
            await expect(service.createPortalSession('cus_1', OFFER)).resolves.toBe('https://billing.stripe.com/p/x');

            const params = stripe.billingPortal.configurations.create.mock.calls[0]![0];
            expect(params.features.subscription_update).toEqual({
                enabled: true,
                default_allowed_updates: ['price'],
                products: [
                    { product: 'prod_growth', prices: ['price_growth'] },
                    { product: 'prod_scale', prices: ['price_scale'] }
                ],
                proration_behavior: 'create_prorations'
            });
            expect(params.business_profile).toEqual({ headline: OFFER.headline, privacy_policy_url: 'https://acme.example/privacy' });
            // Everything else is the account's own default, as set in Stripe's dashboard.
            expect(params.features.subscription_cancel).toEqual({
                enabled: true,
                mode: 'at_period_end',
                proration_behavior: 'none',
                cancellation_reason: { enabled: false, options: [] }
            });
            expect(params.features.payment_method_update).toEqual({ enabled: true });
            expect(params.features.invoice_history).toEqual({ enabled: true });
            expect(stripe.billingPortal.sessions.create.mock.calls[0]![0]).toEqual({
                customer: 'cus_1',
                return_url: 'https://app.example/billing',
                configuration: 'bpc_offer_1'
            });
        });

        it('reuses the configuration of an offer already seen', async () => {
            redis.get.mockResolvedValue('bpc_cached');

            await service.createPortalSession('cus_1', OFFER);

            expect(stripe.billingPortal.configurations.create).not.toHaveBeenCalled();
            expect(stripe.billingPortal.sessions.create.mock.calls[0]![0]).toMatchObject({ configuration: 'bpc_cached' });
        });

        it('turns plan switching off when no plan fits, and keeps the rest of the portal', async () => {
            await service.createPortalSession('cus_1', { prices: [], headline: 'Plans below what you use now are not offered' });

            expect(stripe.billingPortal.configurations.create.mock.calls[0]![0].features.subscription_update).toMatchObject({
                enabled: false,
                default_allowed_updates: [],
                products: []
            });
        });

        it('answers 503 when the Stripe account has no default portal configuration', async () => {
            stripe.billingPortal.configurations.list.mockResolvedValue({ data: [] });

            await expect(service.createPortalSession('cus_1', OFFER)).rejects.toMatchObject({ status: 503 });
            expect(stripe.billingPortal.sessions.create).not.toHaveBeenCalled();
        });
    });
});
