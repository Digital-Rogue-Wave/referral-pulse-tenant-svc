import { HttpException, HttpStatus, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Stripe from 'stripe';
import { AllConfigType } from '@config/config.type';
import { BillingPlanEnum } from '@common/enums/billing.enum';
import { AppLoggerService } from '@common/logging/app-logger.service';
import { DateService } from '@common/helper/date.service';
import { TenantContextService } from '@common/tenant-aware/tenant-context.service';
import { RedisService } from '@common/redis/redis.service';

import type { PortalOffer } from './portal-offer.service';
import { offerKey, portalConfigurationParams } from './stripe-portal-configuration';

/** Network retries the SDK makes itself; it sends an idempotency key with each retried write. */
const STRIPE_NETWORK_RETRIES = 2;
const STRIPE_TIMEOUT_MS = 20_000;
/** A derived portal configuration is looked up by its offer for this long (a lost entry only creates another one). */
const PORTAL_CONFIGURATION_TTL_SECONDS = 30 * 86_400;

@Injectable()
export class StripeService {
    private client: Stripe | null = null;

    constructor(
        private readonly configService: ConfigService<AllConfigType>,
        private readonly logger: AppLoggerService,
        private readonly dateService: DateService,
        private readonly context: TenantContextService,
        private readonly redis: RedisService
    ) {
        this.logger.setContext(StripeService.name);
    }

    private stripeClient(): Stripe {
        if (this.client) {
            return this.client;
        }
        const secretKey = this.configService.get('stripeConfig.secretKey', {
            infer: true
        });
        if (!secretKey) {
            throw new Error('Stripe secret key is not configured');
        }
        this.client = new Stripe(secretKey, { maxNetworkRetries: STRIPE_NETWORK_RETRIES, timeout: STRIPE_TIMEOUT_MS });
        return this.client;
    }

    /**
     * Idempotency for a Stripe write made on behalf of an API request: the request's own `Idempotency-Key`,
     * scoped by operation and subject. A client retrying its request can then never repeat the Stripe side
     * effect (a second checkout, a second proration invoice). Writes made outside a request rely on the SDK's
     * own retry keys.
     */
    private writeOptions(operation: string, subject: string): Stripe.RequestOptions | undefined {
        const requestKey = this.context.getIdempotencyKey();
        return requestKey ? { idempotencyKey: `${operation}:${subject}:${requestKey}`.slice(0, 255) } : undefined;
    }

    resolvePlanFromSubscription(subscription: Stripe.Subscription): BillingPlanEnum | null {
        const cfg = this.configService.get('stripeConfig', { infer: true });
        const items = subscription.items?.data ?? [];
        const firstItem = items[0];
        const priceId = firstItem?.price?.id ?? null;

        return priceId ? this.planForPriceId(priceId) : null;
    }

    /** The plan a configured Stripe price id (`STRIPE_<PLAN>_PRICE_ID`) belongs to, or null for an unknown price. */
    planForPriceId(priceId: string): BillingPlanEnum | null {
        const cfg = this.configService.get('stripeConfig', { infer: true });
        if (!cfg) {
            return null;
        }

        // One entry per plan (US1.8.1 F1): an `if` per plan had already lost Scale once.
        const planByPriceId: [string | undefined, BillingPlanEnum][] = [
            [cfg.freePriceId, BillingPlanEnum.FREE],
            [cfg.starterPriceId, BillingPlanEnum.STARTER],
            [cfg.growthPriceId, BillingPlanEnum.GROWTH],
            [cfg.scalePriceId, BillingPlanEnum.SCALE],
            [cfg.enterprisePriceId, BillingPlanEnum.ENTERPRISE]
        ];
        return planByPriceId.find(([configured]) => configured && configured === priceId)?.[1] ?? null;
    }

    async listActiveRecurringPricesWithProducts(): Promise<Stripe.Price[]> {
        const stripe = this.stripeClient();

        const prices: Stripe.Price[] = [];
        let startingAfter: string | undefined;

        // Paginate through all active recurring prices, expanding the related product
        // to have enough information for local plan sync.
        // NOTE: This intentionally does not filter by specific product IDs; consumers
        // of this method are expected to apply any domain-specific filtering.
        // The method is defensive against Stripe pagination and can be safely reused
        // by background jobs or admin-triggered sync flows.
        // Stripe API returns up to 100 items per page.
        // See: https://docs.stripe.com/api/prices/list
        while (true) {
            const page = await stripe.prices.list({
                active: true,
                limit: 100,
                expand: ['data.product'],
                ...(startingAfter ? { starting_after: startingAfter } : {})
            });

            prices.push(...page.data);

            if (!page.has_more) {
                break;
            }

            const last = page.data[page.data.length - 1];
            if (!last) {
                break;
            }
            startingAfter = last.id;
        }

        this.logger.log(`Fetched ${prices.length} active recurring Stripe prices for plan sync`);

        return prices;
    }

    private priceIdForPlan(plan: BillingPlanEnum): string {
        const cfg = this.configService.get('stripeConfig', { infer: true });

        switch (plan) {
            case BillingPlanEnum.FREE:
                if (!cfg?.freePriceId) {
                    throw new HttpException('Stripe Free price ID is not configured', HttpStatus.BAD_REQUEST);
                }
                return cfg.freePriceId;
            case BillingPlanEnum.STARTER:
                if (!cfg?.starterPriceId) {
                    throw new HttpException('Stripe Starter price ID is not configured', HttpStatus.BAD_REQUEST);
                }
                return cfg.starterPriceId;
            case BillingPlanEnum.GROWTH:
                if (!cfg?.growthPriceId) {
                    throw new HttpException('Stripe Growth price ID is not configured', HttpStatus.BAD_REQUEST);
                }
                return cfg.growthPriceId;
            case BillingPlanEnum.SCALE:
                if (!cfg?.scalePriceId) {
                    throw new HttpException('Stripe Scale price ID is not configured', HttpStatus.BAD_REQUEST);
                }
                return cfg.scalePriceId;
            case BillingPlanEnum.ENTERPRISE:
                if (!cfg?.enterprisePriceId) {
                    throw new HttpException('Stripe Enterprise price ID is not configured', HttpStatus.BAD_REQUEST);
                }
                return cfg.enterprisePriceId;
            default:
                throw new HttpException(`No Stripe price mapping for plan: ${plan}`, HttpStatus.BAD_REQUEST);
        }
    }

    /**
     * Checkout for a paid plan. The tenant's existing Stripe customer is reused (one customer per tenant), the
     * subscription carries the tenant id in its metadata, and with Stripe Tax on, the billing address and tax
     * ids are collected so VAT is computed.
     */
    async createSubscriptionCheckoutSession(params: {
        tenantId: string;
        plan: BillingPlanEnum;
        userId?: string;
        couponCode?: string;
        customerId?: string | null;
    }): Promise<{ id: string; url: string | null }> {
        const stripe = this.stripeClient();

        const successUrl = this.configService.get('stripeConfig.successUrl', {
            infer: true
        });
        const cancelUrl = this.configService.get('stripeConfig.cancelUrl', {
            infer: true
        });

        if (!successUrl || !cancelUrl) {
            throw new HttpException('Stripe success/cancel URLs are not configured', HttpStatus.BAD_REQUEST);
        }

        const priceId = this.priceIdForPlan(params.plan);

        let promotionCode: Stripe.PromotionCode | null = null;

        if (params.couponCode) {
            const promoList = await stripe.promotionCodes.list({
                code: params.couponCode,
                active: true,
                limit: 1
            });

            promotionCode = promoList.data[0] ?? null;

            if (!promotionCode) {
                throw new HttpException('Invalid or inactive coupon code', HttpStatus.BAD_REQUEST);
            }
        }

        const metadata: Record<string, string> = {
            tenantId: params.tenantId,
            planId: params.plan
        };

        if (params.userId) {
            metadata.userId = params.userId;
        }

        if (params.couponCode) {
            metadata.couponCode = params.couponCode;
        }

        const automaticTax = this.configService.get('stripeConfig.automaticTax', { infer: true }) === true;
        const session = await stripe.checkout.sessions.create(
            {
                mode: 'subscription',
                line_items: [{ price: priceId, quantity: 1 }],
                success_url: successUrl,
                cancel_url: cancelUrl,
                client_reference_id: params.tenantId,
                metadata,
                subscription_data: { metadata: { tenantId: params.tenantId } },
                ...(params.customerId ? { customer: params.customerId } : {}),
                ...(automaticTax
                    ? {
                          automatic_tax: { enabled: true },
                          tax_id_collection: { enabled: true },
                          billing_address_collection: 'required' as const,
                          ...(params.customerId ? { customer_update: { address: 'auto' as const, name: 'auto' as const } } : {})
                      }
                    : {}),
                ...(promotionCode ? { discounts: [{ promotion_code: promotionCode.id }] } : {})
            },
            this.writeOptions('checkout', `${params.tenantId}:${params.plan}`)
        );

        this.logger.log(`Created Stripe Checkout Session ${session.id} for tenant ${params.tenantId}, plan ${params.plan}`);

        return { id: session.id, url: session.url };
    }

    /** The customer a charge belongs to (dispute events carry only the charge id). */
    async getChargeCustomerId(chargeId: string): Promise<string | undefined> {
        const charge = await this.stripeClient().charges.retrieve(chargeId);
        return typeof charge.customer === 'string' ? charge.customer : (charge.customer?.id ?? undefined);
    }

    async getSubscription(stripeSubscriptionId: string): Promise<Stripe.Subscription> {
        const stripe = this.stripeClient();
        const subscription = await stripe.subscriptions.retrieve(stripeSubscriptionId);
        this.logger.log(`Fetched Stripe subscription ${stripeSubscriptionId}`);
        return subscription;
    }

    /**
     * Ends a subscription now, without a refund or a final prorated invoice. Idempotent: a subscription that
     * has already ended is left as it is, so a retried deletion does not fail on it.
     */
    async cancelSubscriptionNow(stripeSubscriptionId: string): Promise<void> {
        const stripe = this.stripeClient();
        const subscription = await stripe.subscriptions.retrieve(stripeSubscriptionId);
        if (subscription.status === 'canceled' || subscription.status === 'incomplete_expired') {
            return;
        }
        await stripe.subscriptions.cancel(stripeSubscriptionId, {}, { idempotencyKey: `tenant-deletion:${stripeSubscriptionId}` });
        this.logger.log(`Canceled Stripe subscription ${stripeSubscriptionId}`);
    }

    constructWebhookEvent(payload: Buffer | string, signature: string): Stripe.Event {
        const stripe = this.stripeClient();
        const cfg = this.configService.get('stripeConfig', { infer: true });
        const webhookSecret = cfg?.webhookSecret as string | undefined;
        if (!webhookSecret) {
            throw new HttpException('Stripe webhook secret is not configured', HttpStatus.BAD_REQUEST);
        }

        return stripe.webhooks.constructEvent(payload, signature, webhookSecret);
    }

    /** One page of invoices, newest first, paged with Stripe's own cursors (invoice ids). */
    async listInvoicesForCustomer(
        customerId: string,
        page: { limit: number; startingAfter?: string; endingBefore?: string }
    ): Promise<{
        hasMore: boolean;
        data: {
            id: string;
            number: string | null;
            status: string | null;
            currency: string;
            amountDue: number;
            amountPaid: number;
            createdAt: Date;
            periodStart: Date | null;
            periodEnd: Date | null;
            hostedInvoiceUrl: string | null;
            invoicePdfUrl: string | null;
        }[];
    }> {
        const stripe = this.stripeClient();

        const list = await stripe.invoices.list({
            customer: customerId,
            limit: page.limit,
            ...(page.startingAfter ? { starting_after: page.startingAfter } : {}),
            ...(page.endingBefore && !page.startingAfter ? { ending_before: page.endingBefore } : {})
        });

        const data = list.data.map((invoice) => {
            const createdTs = invoice.created ?? 0;

            return {
                id: invoice.id,
                number: invoice.number ?? null,
                status: invoice.status ?? null,
                currency: invoice.currency,
                amountDue: invoice.amount_due,
                amountPaid: invoice.amount_paid,
                createdAt: this.dateService.fromUnix(createdTs).toDate(),
                ...this.billedPeriod(invoice),
                hostedInvoiceUrl: invoice.hosted_invoice_url ?? null,
                invoicePdfUrl: invoice.invoice_pdf ?? null
            };
        });
        return { hasMore: list.has_more, data };
    }

    /**
     * The period an invoice bills for. On a subscription invoice Stripe's own `period_start`/`period_end` is the
     * previous period (both equal the creation time on the first invoice); the billed period is on its lines.
     */
    private billedPeriod(invoice: Stripe.Invoice): { periodStart: Date | null; periodEnd: Date | null } {
        const lines = invoice.lines?.data ?? [];
        const start = lines.length ? Math.min(...lines.map((line) => line.period.start)) : invoice.period_start;
        const end = lines.length ? Math.max(...lines.map((line) => line.period.end)) : invoice.period_end;
        const toDate = (ts: number | undefined): Date | null => (ts ? this.dateService.fromUnix(ts).toDate() : null);
        return { periodStart: toDate(start), periodEnd: toDate(end) };
    }

    /**
     * A Stripe Customer Portal session: the Owner changes the plan, manages cards, billing address and tax ids, and
     * downloads invoices on Stripe's hosted page. Plan switching offers only the plans that hold the tenant's current
     * usage (US1.8.2 AC3). Returns Stripe's short-lived URL.
     */
    async createPortalSession(customerId: string, offer: PortalOffer): Promise<string> {
        const returnUrl = this.configService.get('stripeConfig.portalReturnUrl', { infer: true });
        if (!returnUrl) {
            throw new HttpException('Stripe portal return URL is not configured', HttpStatus.SERVICE_UNAVAILABLE);
        }
        const configuration = await this.portalConfigurationFor(offer);
        const session = await this.stripeClient().billingPortal.sessions.create(
            { customer: customerId, return_url: returnUrl, configuration },
            this.writeOptions('portal', customerId)
        );
        return session.url;
    }

    /** The portal configuration for this offer: derived once from the account's default one, then reused. */
    private async portalConfigurationFor(offer: PortalOffer): Promise<string> {
        const client = this.stripeClient();
        const [base] = (await client.billingPortal.configurations.list({ is_default: true, limit: 1 })).data;
        if (!base) {
            throw new HttpException('The Stripe account has no default portal configuration', HttpStatus.SERVICE_UNAVAILABLE);
        }
        const key = offerKey(base, offer);
        const cacheKey = `stripe:portal-configuration:${key}`;
        const cached = await this.redis.get<string>(cacheKey, { tenantScoped: false });
        if (cached) {
            return cached;
        }
        const created = await client.billingPortal.configurations.create(portalConfigurationParams(base, offer, key), {
            idempotencyKey: `portal-configuration:${key}`
        });
        await this.redis.set(cacheKey, created.id, { tenantScoped: false, ttl: PORTAL_CONFIGURATION_TTL_SECONDS });
        return created.id;
    }
}
