import { mock, MockProxy } from 'jest-mock-extended';

import { DatabaseService } from '@app/database/database.service';

import { PlanLimitService } from './plan-limit.service';
import { PortalOfferService } from './portal-offer.service';

const plan = (name: string, limits: Record<string, number>) => ({ name, limits, stripeProductId: `prod_${name}`, stripePriceId: `price_${name}` });
const CATALOG = [
    plan('Scale', { seats: 40, campaigns: 150, sdk_requests_per_minute: 50_000 }),
    plan('Starter', { seats: 5, campaigns: 10, sdk_requests_per_minute: 2_000 }),
    plan('Growth', { seats: 15, campaigns: 50, sdk_requests_per_minute: 10_000 })
];

describe('What the Owner may switch to in the billing portal (US1.8.2 AC3)', () => {
    let findMany: jest.Mock;
    let planLimits: MockProxy<PlanLimitService>;
    let offers: PortalOfferService;

    const using = (usage: Record<string, number>) => planLimits.entitlementsOf.mockResolvedValue({ usage } as never);

    beforeEach(() => {
        findMany = jest.fn().mockResolvedValue(CATALOG);
        planLimits = mock<PlanLimitService>();
        offers = new PortalOfferService({ plan: { findMany } } as unknown as DatabaseService, planLimits);
    });

    describe('given usage every self-service plan holds', () => {
        it('then all three are offered, smallest first, with no explanation', async () => {
            using({ seats: 2, campaigns: 1, sdk_requests_per_minute: 0 });

            const offer = await offers.of('t1');

            expect(offer.prices.map((p) => p.plan)).toEqual(['Starter', 'Growth', 'Scale']);
            expect(offer.prices[0]).toEqual({ plan: 'Starter', product: 'prod_Starter', price: 'price_Starter' });
            expect(offer.headline).toBeNull();
        });

        it('then only the catalogue plans sold on Stripe are read: Free and Enterprise never', async () => {
            using({});

            await offers.of('t1');

            expect(findMany.mock.calls[0]![0].where).toMatchObject({
                tenantId: null,
                name: { in: ['Starter', 'Growth', 'Scale'] },
                isActive: true,
                stripePriceId: { not: null },
                stripeProductId: { not: null }
            });
        });
    });

    describe('given 8 seats and 12 campaigns in use', () => {
        it('then Starter is not offered, and the headline says why', async () => {
            using({ seats: 8, campaigns: 12 });

            const offer = await offers.of('t1');

            expect(offer.prices.map((p) => p.plan)).toEqual(['Growth', 'Scale']);
            expect(offer.headline).toBe('Starter is below what you use now: seats, campaigns');
        });
    });

    describe('given usage only Scale holds', () => {
        it('then the two smaller plans are named', async () => {
            using({ seats: 20 });

            const offer = await offers.of('t1');

            expect(offer.prices.map((p) => p.plan)).toEqual(['Scale']);
            expect(offer.headline).toBe('Starter and Growth are below what you use now: seats');
        });
    });

    describe('given usage above every plan, on several metrics', () => {
        it('then nothing is offered, and a longer explanation falls back to the short one', async () => {
            using({ seats: 500, campaigns: 900, email_sends: 10 });

            const offer = await offers.of('t1');

            expect(offer.prices).toEqual([]);
            expect(offer.headline).toBe('Plans below what you use now are not offered');
        });
    });

    it('never counts the SDK rate limit as usage', async () => {
        using({ sdk_requests_per_minute: 999_999 });

        await expect(offers.of('t1')).resolves.toMatchObject({ headline: null });
    });
});
