import { DatabaseService } from '@app/database/database.service';

import { PortalOfferService } from './portal-offer.service';

const plan = (name: string) => ({ name, stripeProductId: `prod_${name}`, stripePriceId: `price_${name}` });
const CATALOG = [plan('scale'), plan('grow')];

describe('What the Owner may switch to in the billing portal (US1.8.2 AC3, v5.3 R-ACT-10)', () => {
    let findMany: jest.Mock;
    let findUnique: jest.Mock;
    let offers: PortalOfferService;

    const withReferralArr = (minorUnits: number | null) =>
        findUnique.mockResolvedValue({ referralArr12m: minorUnits === null ? null : BigInt(minorUnits) });

    beforeEach(() => {
        findMany = jest.fn().mockResolvedValue(CATALOG);
        findUnique = jest.fn();
        offers = new PortalOfferService({ plan: { findMany }, tenant: { findUnique } } as unknown as DatabaseService);
    });

    describe('given a referral ARR below every cap', () => {
        it('then both sold plans are offered, smallest first, with no explanation', async () => {
            withReferralArr(1_000_000);

            const offer = await offers.of('t1');

            expect(offer.prices.map((p) => p.plan)).toEqual(['grow', 'scale']);
            expect(offer.prices[0]).toEqual({ plan: 'grow', product: 'prod_grow', price: 'price_grow' });
            expect(offer.headline).toBeNull();
        });

        it('then only the catalogue plans sold on Stripe are read: the trial and Enterprise never', async () => {
            withReferralArr(null);

            await offers.of('t1');

            expect(findMany.mock.calls[0]![0].where).toMatchObject({
                tenantId: null,
                name: { in: ['grow', 'scale'] },
                isActive: true,
                stripePriceId: { not: null },
                stripeProductId: { not: null }
            });
        });
    });

    describe('given a referral ARR at Grow’s €50K cap', () => {
        it('then grow is not offered, and the headline says why', async () => {
            withReferralArr(5_000_000);

            const offer = await offers.of('t1');

            expect(offer.prices.map((p) => p.plan)).toEqual(['scale']);
            expect(offer.headline).toBe('grow is below your referral ARR');
        });
    });

    describe('given a referral ARR at Scale’s €100K cap', () => {
        it('then nothing self-service is offered, and both plans are named', async () => {
            withReferralArr(10_000_000);

            const offer = await offers.of('t1');

            expect(offer.prices).toEqual([]);
            expect(offer.headline).toBe('grow and scale are below your referral ARR');
        });
    });
});
