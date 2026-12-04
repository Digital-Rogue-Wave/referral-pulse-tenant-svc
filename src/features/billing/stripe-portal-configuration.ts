import { createHash } from 'crypto';
import type Stripe from 'stripe';

import type { PortalOffer } from './portal-offer.service';

/** Marks the configurations this service derives from the account's default one. */
export const OFFER_METADATA_KEY = 'referralai_plan_offer';

/** Identifies one offer on one version of the default configuration: same key, same Stripe configuration. */
export function offerKey(base: Stripe.BillingPortal.Configuration, offer: PortalOffer): string {
    return createHash('sha256')
        .update(JSON.stringify({ base: base.id, updated: base.updated, offer }))
        .digest('hex')
        .slice(0, 32);
}

/**
 * The account's default portal configuration (what the Owner set in Stripe's dashboard), with plan switching limited
 * to the offered prices and the headline explaining the others (US1.8.2 AC3). Everything else is copied as it is.
 */
export function portalConfigurationParams(
    base: Stripe.BillingPortal.Configuration,
    offer: PortalOffer,
    key: string
): Stripe.BillingPortal.ConfigurationCreateParams {
    const { features, business_profile: profile } = base;
    const cancel = features.subscription_cancel;
    const update = features.subscription_update;
    return {
        business_profile: {
            headline: offer.headline ?? profile.headline ?? '',
            ...(profile.privacy_policy_url ? { privacy_policy_url: profile.privacy_policy_url } : {}),
            ...(profile.terms_of_service_url ? { terms_of_service_url: profile.terms_of_service_url } : {})
        },
        ...(base.default_return_url ? { default_return_url: base.default_return_url } : {}),
        features: {
            customer_update: { enabled: features.customer_update.enabled, allowed_updates: features.customer_update.allowed_updates },
            invoice_history: { enabled: features.invoice_history.enabled },
            payment_method_update: { enabled: features.payment_method_update.enabled },
            subscription_cancel: {
                enabled: cancel.enabled,
                mode: cancel.mode,
                proration_behavior: cancel.proration_behavior,
                cancellation_reason: { enabled: cancel.cancellation_reason.enabled, options: cancel.cancellation_reason.options }
            },
            subscription_update: {
                // The portal is where plans change (v5.2 API §3.17): on whenever a plan fits, off when none does.
                enabled: offer.prices.length > 0,
                default_allowed_updates: offer.prices.length > 0 ? ['price'] : [],
                products: productsOf(offer),
                proration_behavior: update.proration_behavior,
                ...(update.billing_cycle_anchor ? { billing_cycle_anchor: update.billing_cycle_anchor } : {})
            }
        },
        metadata: { [OFFER_METADATA_KEY]: key }
    };
}

function productsOf(offer: PortalOffer): Stripe.BillingPortal.ConfigurationCreateParams.Features.SubscriptionUpdate.Product[] {
    const byProduct = new Map<string, string[]>();
    for (const { product, price } of offer.prices) {
        byProduct.set(product, [...(byProduct.get(product) ?? []), price]);
    }
    return [...byProduct].map(([product, prices]) => ({ product, prices }));
}
