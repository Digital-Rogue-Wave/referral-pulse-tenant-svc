import { ConnectionProvider } from '@domains/connection';

import { ConnectionTester } from './connection-tester';

const tester = (http: { get?: jest.Mock; post?: jest.Mock }, override?: string): ConnectionTester =>
    new ConnectionTester(http as never, { get: () => override } as never);

const refusal = (status?: number): jest.Mock => jest.fn().mockRejectedValue(status ? { response: { status } } : new Error('ECONNREFUSED'));
const PAYOUTS = 'openid https://uri.paypal.com/payments/payouts';

/** v5.5 US1.5.9 for the providers Nango cannot hold a credential for. */
describe('The outbound check of a directly integrated provider', () => {
    it('asks PayPal live for a token with client id and secret, and accepts an account with payouts', async () => {
        const post = jest.fn().mockResolvedValue({ data: { scope: PAYOUTS } });

        await expect(tester({ post }).check(ConnectionProvider.PAYPAL, 'sec', { clientId: 'cid', environment: 'live' })).resolves.toBeNull();

        expect(post.mock.calls[0][0]).toBe('https://api-m.paypal.com/v1/oauth2/token');
        expect(post.mock.calls[0][2].headers.Authorization).toBe(`Basic ${Buffer.from('cid:sec').toString('base64')}`);
    });

    it('says so when payouts are not enabled on the PayPal account', async () => {
        const post = jest.fn().mockResolvedValue({ data: { scope: 'openid' } });

        await expect(tester({ post }).check(ConnectionProvider.PAYPAL, 'sec', { clientId: 'cid' })).resolves.toMatchObject({
            code: 'account_not_enabled'
        });
    });

    it('signs in to Borderless with the issuer and its secret key', async () => {
        const post = jest.fn().mockResolvedValue({ data: { token: 'tok' } });

        await expect(tester({ post }).check(ConnectionProvider.BORDERLESS, 'sec', { issuer: 'iss' })).resolves.toBeNull();

        expect(post).toHaveBeenCalledWith(
            'https://sandbox.api.getborderless.com/authentication',
            { issuer: 'iss', secretKey: 'sec' },
            expect.objectContaining({ retries: 0 })
        );
    });

    it('pings Runa with the key and the dated API version', async () => {
        const get = jest.fn().mockResolvedValue({ data: {} });

        await expect(tester({ get }).check(ConnectionProvider.RUNA, 'key', { environment: 'live' })).resolves.toBeNull();

        expect(get).toHaveBeenCalledWith(
            'https://api.runa.io/v2/ping',
            expect.objectContaining({ headers: { 'X-Api-Key': 'key', 'X-Api-Version': '2024-02-05' } })
        );
    });

    it('reads the Tango customers as the platform', async () => {
        const get = jest.fn().mockResolvedValue({ data: [] });

        await expect(tester({ get }).check(ConnectionProvider.TANGO, 'key', { platformName: 'Acme' })).resolves.toBeNull();

        expect(get.mock.calls[0][0]).toBe('https://integration-api.tangocard.com/raas/v2/customers');
        expect(get.mock.calls[0][1].headers.Authorization).toBe(`Basic ${Buffer.from('Acme:key').toString('base64')}`);
    });

    it.each([
        [401, 'invalid_credentials'],
        [403, 'insufficient_scope'],
        [500, 'provider_unavailable'],
        [undefined, 'provider_unavailable']
    ])('reads a %p answer as %s, without the credential', async (status, code) => {
        const failure = await tester({ get: refusal(status) }).check(ConnectionProvider.RUNA, 'runa-secret', {});

        expect(failure).toMatchObject({ code });
        expect(JSON.stringify(failure)).not.toContain('runa-secret');
    });

    it('sends every probe to the configured stub origin in local runs', async () => {
        const get = jest.fn().mockResolvedValue({ data: {} });

        await tester({ get }, 'http://localhost:5099/').check(ConnectionProvider.RUNA, 'k', {});

        expect(get.mock.calls[0][0]).toBe('http://localhost:5099/ping');
    });

    it.each([
        [ConnectionProvider.PAYPAL, 'sec', 'config.client_id is missing'],
        [ConnectionProvider.BORDERLESS, 'sec', 'config.issuer is missing'],
        [ConnectionProvider.TANGO, 'key', 'config.platform_name is missing'],
        [ConnectionProvider.RUNA, undefined, 'This connection has no outbound credential']
    ])('explains a %s check it cannot run', async (provider, apiKey, message) => {
        await expect(tester({}).check(provider, apiKey, {})).resolves.toEqual({ code: 'invalid_credentials', message });
    });
});
