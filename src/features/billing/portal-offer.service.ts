import { Injectable } from '@nestjs/common';

import { DatabaseService } from '@app/database/database.service';
import { BillingPlanEnum, referralArrCapOf } from '@common/enums/billing.enum';

/** The plans the Owner can switch to in Stripe's portal: the trial is not sold, Enterprise is sold by sales (F2, F6). */
const SELF_SERVICE_PLANS: readonly BillingPlanEnum[] = [BillingPlanEnum.GROW, BillingPlanEnum.SCALE];
/** Stripe shows one headline per portal configuration; a longer explanation falls back to the short one. */
const HEADLINE_MAX = 60;

export interface PortalPrice {
    readonly plan: string;
    readonly product: string;
    readonly price: string;
}

/** What the Owner may switch to in the portal, and why the other plans are not offered (null when all are). */
export interface PortalOffer {
    readonly prices: readonly PortalPrice[];
    readonly headline: string | null;
}

/**
 * US1.8.2 AC3: a downgrade below current usage is refused by the portal configuration, with an explanation. Since
 * v5.3 (R-ACT-10) the only measure is the trailing-12-month referral ARR: a plan whose cap it already reaches is not offered.
 */
@Injectable()
export class PortalOfferService {
    constructor(private readonly prisma: DatabaseService) {}

    async of(tenantId: string): Promise<PortalOffer> {
        const tenant = await this.prisma.tenant.findUnique({ where: { id: tenantId }, select: { referralArr12m: true } });
        const referralArr = Number(tenant?.referralArr12m ?? 0);
        const plans = await this.selfServicePlans();
        const offered: PortalPrice[] = [];
        const refused: string[] = [];
        for (const plan of plans) {
            const cap = referralArrCapOf(plan.name);
            if (cap !== null && referralArr >= cap) {
                refused.push(plan.name);
                continue;
            }
            offered.push({ plan: plan.name, product: plan.stripeProductId!, price: plan.stripePriceId! });
        }
        return { prices: offered, headline: headlineFor(refused) };
    }

    private async selfServicePlans() {
        const plans = await this.prisma.plan.findMany({
            where: {
                tenantId: null,
                name: { in: [...SELF_SERVICE_PLANS] },
                isActive: true,
                deletedAt: null,
                stripePriceId: { not: null },
                stripeProductId: { not: null }
            },
            select: { name: true, stripePriceId: true, stripeProductId: true }
        });
        return plans.sort((a, b) => SELF_SERVICE_PLANS.indexOf(a.name as BillingPlanEnum) - SELF_SERVICE_PLANS.indexOf(b.name as BillingPlanEnum));
    }
}

/** e.g. "grow is below your referral ARR". */
function headlineFor(refused: readonly string[]): string | null {
    if (refused.length === 0) {
        return null;
    }
    const plans = refused.length === 1 ? `${refused[0]} is` : `${refused.slice(0, -1).join(', ')} and ${refused[refused.length - 1]} are`;
    const headline = `${plans} below your referral ARR`;
    return headline.length <= HEADLINE_MAX ? headline : 'Plans below your referral ARR are not offered';
}
