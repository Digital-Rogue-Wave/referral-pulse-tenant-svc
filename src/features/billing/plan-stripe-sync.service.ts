import { Injectable } from '@nestjs/common';
import type Stripe from 'stripe';

import { Prisma } from '@prisma-gen/generated/client';
import type { BillingPlanEnum } from '@common/enums/billing.enum';

import { PrivilegedDatabaseService } from '@app/database/privileged-database.service';
import { canonicalPlanName } from '@common/enums/billing.enum';
import { AppLoggerService } from '@common/logging/app-logger.service';

import { StripeService } from './stripe.service';
import { PlanService } from './plan.service';

@Injectable()
export class PlanStripeSyncService {
    constructor(
        private readonly prisma: PrivilegedDatabaseService,
        private readonly logger: AppLoggerService,
        private readonly stripeService: StripeService,
        private readonly planService: PlanService
    ) {
        this.logger.setContext(PlanStripeSyncService.name);
    }

    private buildMetadataSnapshot(price: Stripe.Price, product: Stripe.Product | null): Record<string, unknown> | null {
        const metadata: Record<string, unknown> = {
            priceMetadata: { ...price.metadata },
            // US1.8.1 F5: the display price, in minor units, as Stripe bills it.
            ...(price.unit_amount !== null ? { price: { amount: price.unit_amount, currency: price.currency } } : {})
        };

        if (product) {
            metadata.productMetadata = { ...product.metadata };
        }

        return Object.keys((metadata.priceMetadata as object) || {}).length > 0 ||
            (metadata.productMetadata && Object.keys(metadata.productMetadata as object).length > 0)
            ? metadata
            : null;
    }

    private getActiveProduct(price: Stripe.Price): Stripe.Product | null {
        const product = price.product;

        if (!product || typeof product === 'string') {
            return null;
        }

        if ('deleted' in product && product.deleted) {
            return null;
        }

        return product;
    }

    async syncFromStripe(): Promise<void> {
        this.logger.log('Starting Stripe Products/Prices sync for plans');

        let prices: Stripe.Price[];
        try {
            prices = await this.stripeService.listActiveRecurringPricesWithProducts();
        } catch (error) {
            this.logger.warn(`Skipping Stripe Products/Prices sync because Stripe configuration or API is unavailable: ${(error as Error).message}`);
            return;
        }

        const seenStripePriceIds = new Set<string>();

        for (const price of prices) {
            const synced = await this.syncSinglePrice(price);
            if (synced) {
                seenStripePriceIds.add(price.id);
            }
        }

        await this.deactivateStalePlans(seenStripePriceIds);
        await this.planService.invalidateCaches();

        this.logger.log('Completed Stripe Products/Prices sync for plans');
    }

    private async syncSinglePrice(price: Stripe.Price): Promise<boolean> {
        try {
            if (!price.active || price.type !== 'recurring') {
                return false;
            }

            const product = this.getActiveProduct(price);
            // v5.3 R-ACT-10: a plan is defined by its name (its cap follows from it), so only the catalogue's plans are synced.
            const name = this.catalogPlanOf(price, product);

            if (!name) {
                this.logger.debug(`Skipping Stripe price ${price.id}: neither a configured plan price nor a product named grow, scale or enterprise`);
                return false;
            }

            const metadata = this.buildMetadataSnapshot(price, product);
            const interval = price.recurring?.interval ?? null;
            const stripeProductId = product ? product.id : null;
            const metadataJson = (metadata as unknown as Prisma.InputJsonValue) ?? Prisma.JsonNull;

            const existing = await this.prisma.plan.findFirst({
                where: { stripePriceId: price.id, deletedAt: null }
            });

            if (!existing) {
                await this.prisma.plan.create({
                    data: {
                        name,
                        stripePriceId: price.id,
                        stripeProductId,
                        interval,
                        tenantId: null,
                        isActive: true,
                        manualInvoicing: false,
                        metadata: metadataJson
                    }
                });
            } else {
                await this.prisma.plan.update({
                    where: { id: existing.id },
                    data: {
                        name,
                        stripeProductId,
                        interval,
                        metadata: metadataJson,
                        isActive: true
                    }
                });
            }

            return true;
        } catch (error) {
            this.logger.error(`Failed to sync Stripe price ${price.id}: ${(error as Error).message}`, (error as Error).stack);
            return false;
        }
    }

    /**
     * The catalogue plan a price belongs to: its configured price id, or a product named after a plan in any casing
     * (`Grow`). The stored name is the `BillingPlanEnum` value `billings.plan` holds, so a Stripe-cased name never
     * orphans the tenants on that plan. The trial is not sold, so it never comes from Stripe.
     */
    private catalogPlanOf(price: Stripe.Price, product: Stripe.Product | null): BillingPlanEnum | null {
        const known = this.stripeService.planForPriceId(price.id) ?? canonicalPlanName(product?.name);
        return known && known !== 'trial' ? known : null;
    }

    private async deactivateStalePlans(seenStripePriceIds: Set<string>): Promise<void> {
        if (seenStripePriceIds.size === 0) {
            return;
        }

        const existingPlans = await this.prisma.plan.findMany({
            where: { deletedAt: null }
        });

        for (const plan of existingPlans) {
            if (!plan.stripePriceId || seenStripePriceIds.has(plan.stripePriceId)) {
                continue;
            }

            if (plan.isActive) {
                this.logger.log(
                    `Marking plan ${plan.id} (stripePriceId=${plan.stripePriceId}) as inactive because it no longer exists in Stripe sync results`
                );
            }

            await this.prisma.plan.update({
                where: { id: plan.id },
                data: { isActive: false }
            });
        }
    }
}
