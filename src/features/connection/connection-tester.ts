import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { HttpClientService } from '@common/http/http-client.service';
import type { AllConfigType } from '@config/config.type';
import { ConnectionProvider } from '@domains/connection';

import { CheckFailure, failureOf, invalidCredentials } from './connection-check';

interface DirectCall {
    method: 'GET' | 'POST';
    path: string;
    headers: Record<string, string>;
    body?: unknown;
}

const PROBE_TIMEOUT_MS = 5000;
const PAYPAL_PAYOUTS_SCOPE = 'https://uri.paypal.com/payments/payouts';
/** Runa dates its API versions; this is the one its current reference documents. */
const RUNA_API_VERSION = '2024-02-05';

const ORIGINS: Partial<Record<ConnectionProvider, { live: string; sandbox: string }>> = {
    [ConnectionProvider.PAYPAL]: { live: 'https://api-m.paypal.com', sandbox: 'https://api-m.sandbox.paypal.com' },
    [ConnectionProvider.BORDERLESS]: { live: 'https://api.borderless.xyz', sandbox: 'https://sandbox-api.borderless.xyz' },
    [ConnectionProvider.RUNA]: { live: 'https://api.runa.io/v2', sandbox: 'https://playground.runa.io/v2' },
    [ConnectionProvider.TANGO]: { live: 'https://api.tangocard.com/raas/v2', sandbox: 'https://integration-api.tangocard.com/raas/v2' }
};

// MANUAL INTEGRATION (replaced by Nango on 2026-12-12, see event-svc MANUAL-INTEGRATIONS.md): the checks of the providers
// whose credential this service stored itself. Now `NangoConnections.check`.
// [ConnectionProvider.TREMENDOUS]: {
//     method: 'GET',
//     path: '/api/v2/funding_sources',
//     origin: (c) => (live(c) ? 'https://api.tremendous.com' : 'https://testflight.tremendous.com'),
//     authorization: bearer
// },
// [ConnectionProvider.HUBSPOT]: { method: 'GET', path: '/account-info/v3/details', origin: () => 'https://api.hubapi.com', authorization: bearer },
// [ConnectionProvider.SALESFORCE]: {
//     method: 'GET',
//     path: '/services/oauth2/userinfo',
//     origin: (c) => (typeof c.instanceUrl === 'string' ? c.instanceUrl.replace(/\/+$/, '') : null),
//     authorization: bearer
// }

/**
 * The outbound check of the providers Nango cannot hold a credential for: PayPal, Borderless, Runa and Tango
 * (v5.5 API §3.16 `POST /v1/connections/{id}/test`). Each check only reads.
 */
@Injectable()
export class ConnectionTester {
    private readonly baseUrlOverride: string | null;

    constructor(
        private readonly http: HttpClientService,
        configService: ConfigService<AllConfigType>
    ) {
        this.baseUrlOverride = configService.get('connectionConfig.connectionTestBaseUrl', { infer: true }) ?? null;
    }

    async check(provider: ConnectionProvider, apiKey: string | undefined, config: Record<string, unknown>): Promise<CheckFailure | null> {
        if (!apiKey) {
            return invalidCredentials('This connection has no outbound credential');
        }
        try {
            return await this.probe(provider, apiKey, config);
        } catch (error) {
            return failureOf(error);
        }
    }

    private async probe(provider: ConnectionProvider, apiKey: string, config: Record<string, unknown>): Promise<CheckFailure | null> {
        const origin = this.originOf(provider, config);
        switch (provider) {
            case ConnectionProvider.PAYPAL:
                return this.probePayPal(origin, apiKey, config);
            case ConnectionProvider.BORDERLESS:
                return this.probeBorderless(origin, apiKey, config);
            case ConnectionProvider.RUNA:
                await this.call(origin, { method: 'GET', path: '/ping', headers: { 'X-Api-Key': apiKey, 'X-Api-Version': RUNA_API_VERSION } });
                return null;
            case ConnectionProvider.TANGO:
                return this.probeTango(origin, apiKey, config);
            default:
                return { code: 'account_not_enabled', message: `A ${provider} connection has no outbound check` };
        }
    }

    private async probePayPal(origin: string, apiKey: string, config: Record<string, unknown>): Promise<CheckFailure | null> {
        if (typeof config.clientId !== 'string') {
            return invalidCredentials('config.client_id is missing');
        }
        const token = await this.call<{ scope?: string }>(origin, {
            method: 'POST',
            path: '/v1/oauth2/token',
            headers: { Authorization: basic(config.clientId, apiKey), 'Content-Type': 'application/x-www-form-urlencoded' },
            body: 'grant_type=client_credentials'
        });
        // PayPal enables payouts per account, on request: without it the token is valid and every payout is refused.
        return token.scope?.split(' ').includes(PAYPAL_PAYOUTS_SCOPE)
            ? null
            : { code: 'account_not_enabled', message: 'Payouts are not enabled on this PayPal account' };
    }

    private async probeBorderless(origin: string, apiKey: string, config: Record<string, unknown>): Promise<CheckFailure | null> {
        if (typeof config.clientId !== 'string') {
            return invalidCredentials('config.client_id is missing');
        }
        const token = await this.call<{ accessToken: string }>(origin, {
            method: 'POST',
            path: '/v1/auth/m2m/token',
            headers: {},
            body: { clientId: config.clientId, clientSecret: apiKey }
        });
        await this.call(origin, { method: 'GET', path: '/v1/accounts?limit=1', headers: { Authorization: `Bearer ${token.accessToken}` } });
        return null;
    }

    private async probeTango(origin: string, apiKey: string, config: Record<string, unknown>): Promise<CheckFailure | null> {
        if (typeof config.platformName !== 'string') {
            return invalidCredentials('config.platform_name is missing');
        }
        await this.call(origin, {
            method: 'GET',
            path: '/customers',
            headers: { Authorization: basic(config.platformName, apiKey), Accept: 'application/json' }
        });
        return null;
    }

    private originOf(provider: ConnectionProvider, config: Record<string, unknown>): string {
        const origins = ORIGINS[provider];
        return (this.baseUrlOverride ?? (config.environment === 'live' ? origins?.live : origins?.sandbox) ?? '').replace(/\/+$/, '');
    }

    private async call<T>(origin: string, call: DirectCall): Promise<T> {
        const options = { headers: call.headers, timeout: PROBE_TIMEOUT_MS, retries: 0, skipCircuitBreaker: true };
        const url = `${origin}${call.path}`;
        const response = call.method === 'POST' ? await this.http.post<T>(url, call.body, options) : await this.http.get<T>(url, options);
        return response.data;
    }
}

const basic = (user: string, password: string): string => `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`;
