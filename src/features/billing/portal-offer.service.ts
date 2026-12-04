import { Injectable } from '@nestjs/common';

import { DatabaseService } from '@app/database/database.service';
import { BillingPlanEnum } from '@common/enums/billing.enum';

import { limitOf, PlanLimitService } from './plan-limit.service';
import type { PlanLimits } from './plan-limits.type';

/** The plans the Owner can switch to in Stripe's portal: Free is a cancellation, Enterprise is sold by sales (F2, F6). */
const SELF_SERVICE_PLANS: readonly BillingPlanEnum[] = [BillingPlanEnum.STARTER, BillingPlanEnum.GROWTH, BillingPlanEnum.SCALE];
/** A per-minute rate, never "used": it cannot make a plan too small. */
const RATE_LIMITS: ReadonlySet<string> = new Set(['sdk_requests_per_minute']);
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
 * US1.8.2 AC3: a downgrade below current usage is refused by the portal configuration, with an explanation. A plan is
 * offered only if every limit it sets holds what the tenant uses now (seats, campaigns, this month's counters).
 */
@Injectable()
export class PortalOfferService {
    constructor(
        private readonly prisma: DatabaseService,
        private readonly planLimits: PlanLimitService
    ) {}

    async of(tenantId: string): Promise<PortalOffer> {
        const usage = (await this.planLimits.entitlementsOf(tenantId))?.usage ?? {};
        const plans = await this.selfServicePlans();
        const offered: PortalPrice[] = [];
        const refused: { plan: string; metrics: string[] }[] = [];
        for (const plan of plans) {
            const metrics = exceeded(plan.limits as PlanLimits | null, usage);
            if (metrics.length > 0) {
                refused.push({ plan: plan.name, metrics });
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
            select: { name: true, limits: true, stripePriceId: true, stripeProductId: true }
        });
        return plans.sort((a, b) => SELF_SERVICE_PLANS.indexOf(a.name as BillingPlanEnum) - SELF_SERVICE_PLANS.indexOf(b.name as BillingPlanEnum));
    }
}

/** The metrics whose current use is above the plan's limit. */
function exceeded(limits: PlanLimits | null, usage: Record<string, number>): string[] {
    return Object.keys(limits ?? {}).filter((metric) => {
        const limit = limitOf(limits, metric);
        return !RATE_LIMITS.has(metric) && limit !== null && (usage[metric] ?? 0) > limit;
    });
}

/** e.g. "Starter is below what you use now: seats, campaigns". */
function headlineFor(refused: readonly { plan: string; metrics: string[] }[]): string | null {
    if (refused.length === 0) {
        return null;
    }
    const names = refused.map((r) => r.plan);
    const plans = names.length === 1 ? `${names[0]} is` : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]} are`;
    const metrics = [...new Set(refused.flatMap((r) => r.metrics))].map((m) => m.replace(/_/g, ' ')).join(', ');
    const headline = `${plans} below what you use now: ${metrics}`;
    return headline.length <= HEADLINE_MAX ? headline : 'Plans below what you use now are not offered';
}
