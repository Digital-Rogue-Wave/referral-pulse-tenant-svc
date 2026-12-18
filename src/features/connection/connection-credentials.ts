import { HttpStatus } from '@nestjs/common';

import { BaseException } from '@common/exceptions/base.exceptions';
import { ConnectionCredentialsDto, ConnectionProvider, ConnectionPurpose, DIRECTION_OF, PURPOSE_OF, receivesCallbacks } from '@domains/connection';

import { isAuthorisedByLink } from './nango-connections';

/** What one request's credentials become: the inbound secret, and the outbound key we seal or hand to Nango. */
export interface AcceptedCredentials {
    signingSecret?: string;
    outboundKey?: string;
}

/**
 * Which credentials each provider takes (v5.5 API §3.16): Chargebee basic auth, a webhook signing secret, the restricted
 * key of a billing provider, the `api_key` of a payout or gift-card provider, or — for Zapier — none. On create,
 * everything the provider cannot work without is required; on rotate, any subset the provider takes, at least one field.
 */
export function acceptCredentials(
    provider: ConnectionProvider,
    dto: ConnectionCredentialsDto | undefined,
    mode: 'create' | 'rotate'
): AcceptedCredentials {
    const given = dto ?? {};
    if (provider === ConnectionProvider.ZAPIER) {
        refuseAny(given, 'A Zapier connection stores no credentials: Zapier subscribes through POST /v1/webhooks');
        return {};
    }
    const accepted: AcceptedCredentials = { signingSecret: inboundSecretOf(provider, given), outboundKey: outboundKeyOf(provider, given) };
    // Rotating a connection authorised by link asks for a new link, so nothing has to be sent.
    if (mode === 'rotate' && !accepted.signingSecret && !accepted.outboundKey && !isAuthorisedByLink(provider)) {
        throw invalid('credentials', 'Send at least one credential to rotate');
    }
    if (mode === 'create') {
        requireWhatTheProviderNeeds(provider, accepted);
    }
    return accepted;
}

function inboundSecretOf(provider: ConnectionProvider, given: ConnectionCredentialsDto): string | undefined {
    const basic = given.basicAuthUser !== undefined || given.basicAuthPassword !== undefined;
    if (provider === ConnectionProvider.CHARGEBEE) {
        refuse(given.signingSecret, 'credentials.signing_secret', 'Chargebee authenticates with basic_auth_user and basic_auth_password');
        if (basic && (!given.basicAuthUser || !given.basicAuthPassword)) {
            throw invalid('credentials.basic_auth_password', 'Chargebee needs both basic_auth_user and basic_auth_password');
        }
        return basic ? `${given.basicAuthUser}:${given.basicAuthPassword}` : undefined;
    }
    if (basic) {
        throw invalid('credentials.basic_auth_user', `A ${provider} connection takes no basic-auth credentials`);
    }
    if (!needsInboundSecret(provider)) {
        refuse(given.signingSecret, 'credentials.signing_secret', `A ${provider} connection takes no signing secret`);
    }
    return given.signingSecret;
}

function outboundKeyOf(provider: ConnectionProvider, given: ConnectionCredentialsDto): string | undefined {
    if (isAuthorisedByLink(provider)) {
        const message = `Authorise ${provider} through the connect_link of the response`;
        refuse(given.apiKey, 'credentials.api_key', message);
        refuse(given.oauthCode, 'credentials.oauth_code', message);
        refuse(given.restrictedKey, 'credentials.restricted_key', message);
        // MANUAL INTEGRATION (replaced by Nango on 2026-12-12, see event-svc MANUAL-INTEGRATIONS.md): the tenant's own
        // api_key or oauth_code, sealed in `credentials_encrypted`.
        // return { ...(given.apiKey ? { apiKey: given.apiKey } : {}), ...(given.oauthCode ? { oauthCode: given.oauthCode } : {}) };
        return undefined;
    }
    refuse(given.oauthCode, 'credentials.oauth_code', `A ${provider} connection takes no oauth_code`);
    if (isBilling(provider)) {
        refuse(given.apiKey, 'credentials.api_key', `Send the key of a ${provider} connection as restricted_key`);
        requireStripeRestrictedKey(provider, given.restrictedKey);
        return given.restrictedKey;
    }
    refuse(given.restrictedKey, 'credentials.restricted_key', `Send the key of a ${provider} connection as api_key`);
    if (provider === ConnectionProvider.TALLY) {
        refuse(given.apiKey, 'credentials.api_key', 'A Tally connection keeps only the signing secret of its webhook');
    }
    return given.apiKey;
}

/** A secret key would open the tenant's whole Stripe account to us. */
function requireStripeRestrictedKey(provider: ConnectionProvider, key: string | undefined): void {
    if (provider === ConnectionProvider.STRIPE && key && !/^rk_[a-z]+_/.test(key)) {
        throw invalid('credentials.restricted_key', 'Use a Stripe restricted key (rk_…), never a secret key');
    }
}

function requireWhatTheProviderNeeds(provider: ConnectionProvider, accepted: AcceptedCredentials): void {
    if (needsInboundSecret(provider) && !accepted.signingSecret) {
        const field = provider === ConnectionProvider.CHARGEBEE ? 'credentials.basic_auth_user' : 'credentials.signing_secret';
        throw invalid(field, `A ${provider} connection needs the secret its callbacks are verified with`);
    }
    if (!isBilling(provider) && !isAuthorisedByLink(provider) && !isEngagementTool(provider) && !accepted.outboundKey) {
        throw invalid('credentials.api_key', `A ${provider} connection needs an api_key for its outbound calls`);
    }
}

const isBilling = (provider: ConnectionProvider): boolean => PURPOSE_OF[provider] === ConnectionPurpose.BILLING;

/** v5.7 API §3.16: Tally keeps a signing secret only; Kit and MailerLite a signing secret and an optional read-only api_key. */
const isEngagementTool = (provider: ConnectionProvider): boolean =>
    PURPOSE_OF[provider] === ConnectionPurpose.SURVEY || PURPOSE_OF[provider] === ConnectionPurpose.EMAIL_PLATFORM;

/**
 * A CRM's callbacks come through Nango, signed with the platform's Nango key. An OAuth survey or email tool's webhook
 * is created by the platform, which holds its secret (v5.7 API §3.16).
 */
const needsInboundSecret = (provider: ConnectionProvider): boolean =>
    receivesCallbacks(DIRECTION_OF[provider]) && PURPOSE_OF[provider] !== ConnectionPurpose.CRM && !isAuthorisedByLink(provider);

function refuseAny(given: ConnectionCredentialsDto, message: string): void {
    if (Object.values(given).some((value) => value !== undefined)) {
        throw invalid('credentials', message);
    }
}

function refuse(value: string | undefined, field: string, message: string): void {
    if (value !== undefined) {
        throw invalid(field, message);
    }
}

const invalid = (field: string, message: string): BaseException => new BaseException('invalid_request', message, HttpStatus.BAD_REQUEST, field);
