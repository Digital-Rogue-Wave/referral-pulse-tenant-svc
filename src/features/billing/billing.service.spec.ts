import { HttpException, HttpStatus } from '@nestjs/common';
import { mock, MockProxy } from 'jest-mock-extended';
import moment from 'moment';

import { DatabaseService } from '@app/database/database.service';
import { BillingPlanEnum, PaymentStatusEnum, SubscriptionStatusEnum } from '@common/enums/billing.enum';
import { TransactionEventEmitterService } from '@common/events/transaction-event-emitter.service';
import { BaseException } from '@common/exceptions/base.exceptions';
import { DateService } from '@common/helper/date.service';
import { AppLoggerService } from '@common/logging/app-logger.service';
import { TenantContextService } from '@common/tenant-aware/tenant-context.service';
import { TenantStatsService } from '@app/features/tenant/aware/tenant-stats.service';
import { TenantService } from '@app/features/tenant/tenant.service';

import { BillingService } from './billing.service';
import { PlanStateService } from './plan-state.service';
import { PortalOfferService } from './portal-offer.service';
import { StripeService } from './stripe.service';

const FUTURE = new Date(Date.now() + 10 * 86_400_000);
const PAST = new Date(Date.now() - 86_400_000);

const billingRow = (overrides: Record<string, unknown> = {}) => ({
    id: 'bil_1',
    tenantId: 't1',
    plan: BillingPlanEnum.GROW,
    status: SubscriptionStatusEnum.ACTIVE,
    stripeCustomerId: 'cus_1',
    stripeSubscriptionId: 'sub_1',
    stripeTransactionId: null,
    pendingDowngradePlan: null,
    downgradeScheduledAt: null,
    cancellationReason: null,
    cancellationRequestedAt: null,
    cancellationEffectiveAt: null,
    deletedAt: null,
    ...overrides
});

describe('BillingService — the tenant’s subscription', () => {
    let prisma: { billing: Record<string, jest.Mock>; $transaction: jest.Mock };
    let stripe: MockProxy<StripeService>;
    let tenants: MockProxy<TenantService>;
    let stats: MockProxy<TenantStatsService>;
    let events: MockProxy<TransactionEventEmitterService>;
    let portalOffer: MockProxy<PortalOfferService>;
    let service: BillingService;

    const expectHttp = async (promise: Promise<unknown>, status: HttpStatus) => {
        const error = await promise.catch((e: HttpException) => e);
        expect(error).toBeInstanceOf(HttpException);
        expect((error as HttpException).getStatus()).toBe(status);
    };

    beforeEach(() => {
        prisma = {
            billing: { findUnique: jest.fn().mockResolvedValue(billingRow()), create: jest.fn(), update: jest.fn() },
            $transaction: jest.fn((fn: (tx: unknown) => Promise<unknown>) => fn(prisma))
        };
        stripe = mock<StripeService>();
        stripe.getSubscription.mockResolvedValue({
            status: 'active',
            cancel_at_period_end: false,
            items: { data: [{ current_period_end: 1_900_000_000 }] }
        } as never);
        tenants = mock<TenantService>();
        tenants.findOneById.mockResolvedValue({ id: 't1', paymentStatus: 'past_due', trialEndsAt: null } as never);
        stats = mock<TenantStatsService>();
        stats.getStats.mockResolvedValue({ planUsagePercentage: 42 } as never);
        events = mock<TransactionEventEmitterService>();
        const context = mock<TenantContextService>();
        context.getTenantId.mockReturnValue('t1');
        context.getUserId.mockReturnValue('u1');
        const dates = mock<DateService>();
        portalOffer = mock<PortalOfferService>();
        dates.nowMoment.mockImplementation(() => moment('2026-09-22'));
        dates.format.mockImplementation((m: moment.Moment | Date, f: string) => moment(m).format(f));
        dates.subtract.mockImplementation((m: moment.Moment | Date, n: number, unit: moment.unitOfTime.DurationConstructor) =>
            moment(m).subtract(n, unit)
        );
        dates.toISO.mockImplementation((d: Date) => d.toISOString());
        dates.nowISO.mockReturnValue('2026-09-22T00:00:00.000Z');
        dates.diff.mockReturnValue(3.2);
        service = new BillingService(
            prisma as unknown as DatabaseService,
            mock<AppLoggerService>(),
            context,
            events,
            stripe,
            tenants,
            stats,
            dates,
            portalOffer,
            mock<PlanStateService>()
        );
    });

    describe('reading', () => {
        it('creates the trial billing record on first access (v5.3 R-ACT-10)', async () => {
            prisma.billing.findUnique!.mockResolvedValue(null);
            prisma.billing.create!.mockResolvedValue(billingRow({ plan: 'trial', status: 'none', stripeSubscriptionId: null }));

            const view = await service.getCurrentSubscription();

            expect(prisma.billing.create).toHaveBeenCalledWith({ data: { tenantId: 't1', plan: 'trial', status: 'none' } });
            expect(view.plan).toBe('trial');
        });

        it('names the plan as `tenants.plan` does, lowercase (v5.2 DB Model §3)', async () => {
            tenants.findOneById.mockResolvedValue({ id: 't1', plan: 'grow', paymentStatus: 'active', trialEndsAt: null } as never);

            await expect(service.getCurrentSubscription()).resolves.toMatchObject({ plan: 'grow' });
        });

        it('gives Stripe’s billing period once subscribed', async () => {
            stripe.getSubscription.mockResolvedValue({
                status: 'active',
                cancel_at_period_end: false,
                items: { data: [{ current_period_start: 1_800_000_000, current_period_end: 1_900_000_000 }] }
            } as never);

            const view = await service.getCurrentSubscription();

            expect(view.period).toEqual({
                start: new Date(1_800_000_000 * 1000).toISOString(),
                end: new Date(1_900_000_000 * 1000).toISOString()
            });
        });

        it('gives the trial window as the period before any subscription', async () => {
            prisma.billing.findUnique!.mockResolvedValue(billingRow({ plan: 'trial', status: 'none', stripeSubscriptionId: null }));
            const started = new Date('2026-12-01T00:00:00Z');
            const ends = new Date('2026-12-15T00:00:00Z');
            tenants.findOneById.mockResolvedValue({ id: 't1', plan: 'trial', trialStartedAt: started, trialEndsAt: ends } as never);

            const view = await service.getCurrentSubscription();

            expect(view.period).toEqual({ start: started.toISOString(), end: ends.toISOString() });
        });

        it('reports the payment status even for a tenant that never had a trial, with Stripe’s period', async () => {
            const view = await service.getCurrentSubscription();

            expect(view).toMatchObject({
                paymentStatus: PaymentStatusEnum.PAST_DUE,
                trialActive: false,
                planUsagePercentage: 42,
                stripeSubscriptionStatus: 'active',
                stripeCancelAtPeriodEnd: false
            });
            expect(view.stripeCurrentPeriodEnd).toBe(new Date(1_900_000_000 * 1000).toISOString());
        });

        it('shows an active trial with its days remaining', async () => {
            tenants.findOneById.mockResolvedValue({ id: 't1', paymentStatus: 'active', trialEndsAt: FUTURE } as never);

            await expect(service.getCurrentSubscription()).resolves.toMatchObject({ trialActive: true, trialDaysRemaining: 4 });
        });

        it('still answers when Stripe or the stats are unavailable', async () => {
            stripe.getSubscription.mockRejectedValue(new Error('stripe down'));
            stats.getStats.mockRejectedValue(new Error('stats down'));

            await expect(service.getCurrentSubscription()).resolves.toMatchObject({ stripeSubscriptionStatus: null, planUsagePercentage: null });
        });

        it('carries the plan’s referral ARR cap, the last referral ARR, the plan state and the card (v5.3 API: GET /v1/billing/plan)', async () => {
            const computedAt = new Date('2026-12-06T02:00:00Z');
            tenants.findOneById.mockResolvedValue({
                id: 't1',
                plan: 'grow',
                planState: 'cap_reached',
                cardOnFileAt: new Date('2026-11-01T00:00:00Z'),
                referralArr12m: BigInt(5_200_000),
                referralArrComputedAt: computedAt,
                trialEndsAt: null
            } as never);

            const view = await service.getCurrentSubscription();

            expect(view).toMatchObject({
                planState: 'cap_reached',
                cardOnFile: true,
                cap: { referralArr: 5_000_000, currency: 'EUR' },
                usage: { referralArr12m: 5_200_000, computedAt }
            });
        });

        it('has no cap on the trial and no referral ARR before analytics computed one', async () => {
            tenants.findOneById.mockResolvedValue({ id: 't1', plan: 'trial', planState: 'ok', referralArr12m: null, trialEndsAt: null } as never);

            await expect(service.getCurrentSubscription()).resolves.toMatchObject({
                cardOnFile: false,
                cap: { referralArr: null, currency: 'EUR' },
                usage: { referralArr12m: null, computedAt: null }
            });
        });
    });

    describe('checkout and payment methods', () => {
        it('starts a checkout with the tenant’s existing Stripe customer', async () => {
            prisma.billing.findUnique!.mockResolvedValue(billingRow({ plan: BillingPlanEnum.TRIAL, status: 'canceled', stripeSubscriptionId: null }));
            stripe.createSubscriptionCheckoutSession.mockResolvedValue({ id: 'cs_1', url: 'https://checkout.stripe.com/x' });

            await expect(service.subscriptionCheckout(BillingPlanEnum.GROW)).resolves.toMatchObject({
                sessionId: 'cs_1',
                checkoutUrl: 'https://checkout.stripe.com/x'
            });
            expect(stripe.createSubscriptionCheckoutSession).toHaveBeenCalledWith(
                expect.objectContaining({ tenantId: 't1', customerId: 'cus_1', userId: 'u1' })
            );
        });

        it('refuses a second checkout while a subscription is live, so nobody pays twice (F2)', async () => {
            await expect(service.subscriptionCheckout(BillingPlanEnum.SCALE)).rejects.toMatchObject({ status: HttpStatus.CONFLICT });
            expect(stripe.createSubscriptionCheckoutSession).not.toHaveBeenCalled();
        });

        it('refuses the trial and Enterprise at checkout: the trial is not sold, Enterprise is sold by sales (F2, F6)', async () => {
            prisma.billing.findUnique!.mockResolvedValue(billingRow({ status: 'none', stripeSubscriptionId: null }));
            await expectHttp(service.subscriptionCheckout(BillingPlanEnum.TRIAL), HttpStatus.BAD_REQUEST);
            await expectHttp(service.subscriptionCheckout(BillingPlanEnum.ENTERPRISE), HttpStatus.BAD_REQUEST);
            expect(stripe.createSubscriptionCheckoutSession).not.toHaveBeenCalled();
        });

        it('opens the portal with the plans the tenant’s referral ARR still fits (US1.8.2 AC3, v5.3 R-ACT-10)', async () => {
            const offer = {
                prices: [{ plan: BillingPlanEnum.SCALE, product: 'prod_s', price: 'price_s' }],
                headline: 'grow is below your referral ARR'
            };
            portalOffer.of.mockResolvedValue(offer);
            stripe.createPortalSession.mockResolvedValue('https://billing.stripe.com/p/session/x');

            await expect(service.createPortalSession()).resolves.toMatchObject({ url: 'https://billing.stripe.com/p/session/x' });
            expect(stripe.createPortalSession).toHaveBeenCalledWith('cus_1', offer);
        });

        it('refuses the portal without a Stripe customer', async () => {
            prisma.billing.findUnique!.mockResolvedValue(billingRow({ stripeCustomerId: null }));
            await expectHttp(service.createPortalSession(), HttpStatus.BAD_REQUEST);
        });

        it('pages invoices with Stripe cursors in both directions', async () => {
            stripe.listInvoicesForCustomer.mockResolvedValue({ hasMore: true, data: [{ id: 'in_3' }, { id: 'in_2' }] as never });

            await expect(service.listInvoices({ limit: 2 })).resolves.toMatchObject({ nextCursor: 'in_2', prevCursor: null, hasMore: true });
            await expect(service.listInvoices({ startingAfter: 'in_4' })).resolves.toMatchObject({ prevCursor: 'in_3' });
            await expect(service.listInvoices({ endingBefore: 'in_1' })).resolves.toMatchObject({ nextCursor: 'in_2', prevCursor: 'in_3' });

            prisma.billing.findUnique!.mockResolvedValue(billingRow({ stripeCustomerId: null }));
            await expect(service.listInvoices({})).resolves.toEqual({ data: [], hasMore: false, nextCursor: null, prevCursor: null });
        });
    });
});
