import { registerAs } from '@nestjs/config';
import { IsBooleanString, IsOptional, IsString, IsUrl } from 'class-validator';
import validateConfig from '@common/validators/validate-config';
import { MaybeType } from '@app/types';

export type StripeConfig = {
    secretKey?: MaybeType<string>;
    successUrl?: MaybeType<string>;
    cancelUrl?: MaybeType<string>;
    /** v5.3 plans (R-ACT-10): grow, scale, enterprise; the trial is not sold. */
    growPriceId?: MaybeType<string>;
    scalePriceId?: MaybeType<string>;
    enterprisePriceId?: MaybeType<string>;
    webhookSecret?: MaybeType<string>;
    /** Stripe Tax on checkout and invoices (needs Stripe Tax enabled on the account). */
    automaticTax: boolean;
    /** Where the Stripe Customer Portal sends the customer back to. */
    portalReturnUrl?: MaybeType<string>;
};

class StripeEnvValidator {
    @IsString()
    @IsOptional()
    STRIPE_SECRET_KEY?: MaybeType<string>;

    @IsUrl({ require_tld: false })
    @IsOptional()
    STRIPE_SUCCESS_URL?: MaybeType<string>;

    @IsUrl({ require_tld: false })
    @IsOptional()
    STRIPE_CANCEL_URL?: MaybeType<string>;

    @IsString()
    @IsOptional()
    STRIPE_GROW_PRICE_ID?: MaybeType<string>;

    @IsString()
    @IsOptional()
    STRIPE_SCALE_PRICE_ID?: MaybeType<string>;

    @IsString()
    @IsOptional()
    STRIPE_ENTERPRISE_PRICE_ID?: MaybeType<string>;

    @IsString()
    @IsOptional()
    STRIPE_WEBHOOK_SECRET?: MaybeType<string>;

    @IsBooleanString()
    @IsOptional()
    STRIPE_AUTOMATIC_TAX?: MaybeType<string>;

    @IsUrl({ require_tld: false })
    @IsOptional()
    STRIPE_PORTAL_RETURN_URL?: MaybeType<string>;
}

export default registerAs<StripeConfig>('stripeConfig', () => {
    validateConfig(process.env, StripeEnvValidator);

    return {
        secretKey: process.env.STRIPE_SECRET_KEY,
        successUrl: process.env.STRIPE_SUCCESS_URL,
        cancelUrl: process.env.STRIPE_CANCEL_URL,
        growPriceId: process.env.STRIPE_GROW_PRICE_ID,
        scalePriceId: process.env.STRIPE_SCALE_PRICE_ID,
        enterprisePriceId: process.env.STRIPE_ENTERPRISE_PRICE_ID,
        webhookSecret: process.env.STRIPE_WEBHOOK_SECRET,
        automaticTax: process.env.STRIPE_AUTOMATIC_TAX === 'true',
        portalReturnUrl: process.env.STRIPE_PORTAL_RETURN_URL
    };
});
