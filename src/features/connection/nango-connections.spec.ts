import { NangoClient } from '@common/clients/nango.client';
import { ConnectionProvider } from '@domains/connection';

import { NangoConnections } from './nango-connections';

const OWNER = { id: 'conn-1', tenantId: 't1' };
const TAGS = { refrev_connection_id: 'conn-1', refrev_tenant_id: 't1' };

/** The real client over a recording HTTP stub, so what is asserted is what Nango receives. */
const harness = () => {
    const http = {
        get: jest.fn().mockResolvedValue({ data: { connection_id: 'n-1', errors: [] } }),
        post: jest.fn().mockResolvedValue({ data: { data: { connect_link: 'https://connect.nango.dev/x', expires_at: '2026-12-12T10:30:00Z' } } }),
        patch: jest.fn().mockResolvedValue({ data: {} }),
        delete: jest.fn().mockResolvedValue({ data: {} })
    };
    const config = { getOrThrow: () => 'https://api.nango.dev', get: () => 'nango-key' };
    const logger = { setContext: jest.fn(), warn: jest.fn(), error: jest.fn() };
    return { http, connections: new NangoConnections(new NangoClient(http as never, config as never), logger as never) };
};

const ref = (providerConfigKey: string) => ({ connectionId: 'n-1', providerConfigKey });
const refused = (status: number) => ({ response: { status } });

describe('Connections whose credential Nango holds', () => {
    it.each([
        [ConnectionProvider.STRIPE, {}, 'stripe-api-key', { type: 'BASIC', username: 'key', password: '' }, {}],
        [ConnectionProvider.PADDLE, {}, 'paddle', { type: 'API_KEY', apiKey: 'key' }, { subdomain: 'sandbox-api' }],
        [ConnectionProvider.PADDLE, { environment: 'live' }, 'paddle', { type: 'API_KEY', apiKey: 'key' }, { subdomain: 'api' }],
        [ConnectionProvider.CHARGEBEE, { site: 'acme' }, 'chargebee', { type: 'BASIC', username: 'key', password: '' }, { subdomain: 'acme' }]
    ])('imports the restricted key of %s %j', async (provider, config, integration, credentials, connectionConfig) => {
        const { http, connections } = harness();

        const id = await connections.importKey(provider, 'key', config, OWNER);

        expect(http.post).toHaveBeenCalledWith(
            'https://api.nango.dev/connections',
            { provider_config_key: integration, connection_id: id, credentials, connection_config: connectionConfig, tags: TAGS },
            expect.objectContaining({ headers: { Authorization: 'Bearer nango-key' }, retries: 0 })
        );
    });

    it('gives a CRM a connect link whose webhooks go to its own receiver URL', async () => {
        const { http, connections } = harness();

        await expect(connections.connectLink('hubspot', {}, OWNER, 'https://api.refrev.io/inbound/hubspot/conn-1')).resolves.toEqual({
            url: 'https://connect.nango.dev/x',
            expiresAt: new Date('2026-12-12T10:30:00Z')
        });
        expect(http.post.mock.calls[0].slice(0, 2)).toEqual([
            'https://api.nango.dev/connect/sessions',
            { tags: TAGS, allowed_integrations: ['hubspot'], webhook_url_override: 'https://api.refrev.io/inbound/hubspot/conn-1' }
        ]);
    });

    it('gives Tremendous the sandbox page until the connection is live, and no webhook override', async () => {
        const { http, connections } = harness();

        await connections.connectLink('tremendous', {}, OWNER, 'https://api.refrev.io/x');
        await connections.connectLink('tremendous', { environment: 'live' }, OWNER, 'https://api.refrev.io/x');

        expect(http.post.mock.calls.map(([, body]) => body)).toEqual([
            { tags: TAGS, allowed_integrations: ['tremendous-sandbox'] },
            { tags: TAGS, allowed_integrations: ['tremendous'] }
        ]);
    });

    it('asks for a new authorisation of the same connection once it is bound', async () => {
        const { http, connections } = harness();

        await connections.connectLink('hubspot', { nangoConnectionId: 'n-1' }, OWNER);

        expect(http.post.mock.calls[0].slice(0, 2)).toEqual([
            'https://api.nango.dev/connect/sessions/reconnect',
            { connection_id: 'n-1', integration_id: 'hubspot' }
        ]);
    });

    it('checks a Stripe key by reading one customer, then creating and deleting a coupon (US1.5.13)', async () => {
        const { http, connections } = harness();
        http.post.mockResolvedValue({ data: { id: 'cpn_1' } });

        await expect(connections.check('stripe', ref('stripe-api-key'))).resolves.toBeNull();

        expect(http.get.mock.calls[1][0]).toBe('https://api.nango.dev/proxy/v1/customers?limit=1');
        expect(http.post).toHaveBeenCalledWith(
            'https://api.nango.dev/proxy/v1/coupons',
            'name=Connection+test&percent_off=1&duration=once',
            expect.objectContaining({
                headers: expect.objectContaining({ 'Provider-Config-Key': 'stripe-api-key', 'Connection-Id': 'n-1' })
            })
        );
        expect(http.delete.mock.calls[0][0]).toBe('https://api.nango.dev/proxy/v1/coupons/cpn_1');
    });

    it('leaves no usable test coupon at Paddle or Chargebee either', async () => {
        const { http, connections } = harness();
        http.post.mockResolvedValue({ data: { data: { id: 'dsc_1' } } });

        await expect(connections.check('paddle', ref('paddle'))).resolves.toBeNull();
        expect(http.patch.mock.calls[0].slice(0, 2)).toEqual(['https://api.nango.dev/proxy/discounts/dsc_1', { status: 'archived' }]);

        http.post.mockClear();
        await expect(connections.check('chargebee', ref('chargebee'))).resolves.toBeNull();
        const created = new URLSearchParams(http.post.mock.calls[0][1] as string).get('id');
        expect(http.post.mock.calls[1][0]).toBe(`https://api.nango.dev/proxy/api/v2/coupons/${created}/delete`);
    });

    it.each([
        [401, 'invalid_credentials'],
        [403, 'insufficient_scope'],
        [500, 'provider_unavailable']
    ])('reads a %i of the provider as %s', async (status, code) => {
        const { http, connections } = harness();
        http.get.mockResolvedValueOnce({ data: { errors: [] } }).mockRejectedValueOnce(refused(status));

        await expect(connections.check('hubspot', ref('hubspot'))).resolves.toMatchObject({ code });
    });

    it('tells an expired authorisation from a Nango that refuses us', async () => {
        const { http, connections } = harness();

        http.get.mockRejectedValueOnce(refused(424));
        await expect(connections.check('hubspot', ref('hubspot'))).resolves.toMatchObject({ code: 'invalid_credentials' });
        http.get.mockRejectedValueOnce(refused(404));
        await expect(connections.check('hubspot', ref('hubspot'))).resolves.toMatchObject({ code: 'invalid_credentials' });
        // Our own Nango key is wrong: nothing the tenant can fix in their account.
        http.get.mockRejectedValueOnce(refused(401));
        await expect(connections.check('hubspot', ref('hubspot'))).resolves.toMatchObject({ code: 'provider_unavailable' });
    });

    it('recognises only the Nango connection created for this connection', async () => {
        const { http, connections } = harness();
        http.get.mockResolvedValue({ data: { tags: TAGS } });

        await expect(connections.belongsTo('hubspot', {}, 'n-1', 'conn-1')).resolves.toBe(true);
        await expect(connections.belongsTo('hubspot', {}, 'n-1', 'conn-2')).resolves.toBe(false);
    });

    it('reads every page of contact lists, and a size only when HubSpot gives one (US1.5.11)', async () => {
        const { http, connections } = harness();
        http.post
            .mockResolvedValueOnce({
                data: {
                    lists: [
                        { listId: '1', name: 'Customers', objectTypeId: '0-1', additionalProperties: { hs_list_size: '42' } },
                        { listId: '2', name: 'Companies', objectTypeId: '0-2' }
                    ],
                    hasMore: true,
                    offset: 500
                }
            })
            .mockResolvedValueOnce({ data: { lists: [{ listId: '3', name: 'Leads', objectTypeId: '0-1' }], hasMore: false, offset: 501 } });

        await expect(connections.hubSpotLists(ref('hubspot'))).resolves.toEqual([
            { id: '1', name: 'Customers', size: 42 },
            { id: '3', name: 'Leads', size: null }
        ]);
        expect(http.post.mock.calls[1][1]).toMatchObject({ offset: 500 });
    });

    it('answers 503 when Nango fails on a call the request depends on, and never when removing', async () => {
        const { http, connections } = harness();
        http.post.mockRejectedValue(refused(500));
        http.delete.mockRejectedValue(refused(500));

        await expect(connections.importKey(ConnectionProvider.STRIPE, 'rk_live_1', {}, OWNER)).rejects.toMatchObject({ status: 503 });
        await expect(connections.remove(ref('stripe-api-key'))).resolves.toBeUndefined();
    });
});
