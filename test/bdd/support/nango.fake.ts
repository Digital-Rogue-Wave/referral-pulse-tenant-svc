/**
 * Nango as the scenarios need it (nock): it keeps the connections it is given, hands out connect links, and proxies to
 * providers that accept every call unless a scenario refuses them. Only `NANGO_BASE_URL` is intercepted.
 */

import nock from 'nock';

export const NANGO_BASE = 'https://nango.bdd.example';
export const NANGO_KEY = 'nango-bdd-environment-key';

interface HeldConnection {
    connection_id: string;
    provider_config_key: string;
    credentials: Record<string, string>;
    connection_config: Record<string, string>;
    tags: Record<string, string>;
}
interface Link {
    provider_config_key: string;
    tags: Record<string, string>;
    webhookUrl?: string;
}
interface ProxiedCall {
    connectionId: string;
    method: string;
    path: string;
    body: unknown;
}

const held = new Map<string, HeldConnection>();
const links: Link[] = [];
const proxied: ProxiedCall[] = [];
let refusal: number | null = null;

const isOf =
    (connectionId: string) =>
    ({ tags }: { tags: Record<string, string> }): boolean =>
        tags['refrev_connection_id'] === connectionId;

/** What Nango holds for a connection of ours, found by the tag it was given. */
export const heldByNango = (connectionId: string): HeldConnection | undefined => [...held.values()].find(isOf(connectionId));
export const linkFor = (connectionId: string): Link | undefined => links.find(isOf(connectionId));
export const callsThroughNango = (): readonly ProxiedCall[] => proxied;

/** The provider behind Nango answers every call with this status; null accepts them again. */
export const providerRefusesWith = (status: number | null): void => {
    refusal = status;
};

/** The tenant opens the connect link and authorises us at the provider. Returns Nango's id of the connection. */
export function authoriseByLink(connectionId: string, accessToken: string): string {
    const link = linkFor(connectionId);
    if (!link) {
        throw new Error(`No connect link was asked for connection ${connectionId}`);
    }
    const id = `nango-${connectionId.toLowerCase()}`;
    held.set(id, {
        connection_id: id,
        provider_config_key: link.provider_config_key,
        credentials: { access_token: accessToken },
        connection_config: {},
        tags: link.tags
    });
    return id;
}

export function resetNango(): void {
    held.clear();
    links.length = 0;
    proxied.length = 0;
    refusal = null;
}

const HUBSPOT_LISTS = {
    lists: [
        { listId: '11', name: 'Customers 2026', objectTypeId: '0-1', additionalProperties: { hs_list_size: '42' } },
        { listId: '12', name: 'Partner companies', objectTypeId: '0-2', additionalProperties: { hs_list_size: '7' } }
    ],
    hasMore: false,
    offset: 2
};

const MAILCHIMP_WEBHOOK = { id: 'mc-hook-1', signing_secret: 'mailchimp-bdd-signing-secret' };

function answerOfProvider(path: string, method: string): object {
    if (path.startsWith('/forms/')) {
        return { _links: { display: 'https://acme.typeform.com/to/aBc123' } };
    }
    if (/^\/3\.0\/lists\/[^/]+\/webhooks/.test(path)) {
        return method === 'POST' ? MAILCHIMP_WEBHOOK : { webhooks: [] };
    }
    if (path.startsWith('/3.0/lists/')) {
        return { double_optin: path.includes('confirmed') };
    }
    if (path.startsWith('/crm/v3/lists/search')) {
        return HUBSPOT_LISTS;
    }
    return path === '/discounts' ? { data: { id: 'dsc_bdd' } } : { id: 'cpn_bdd' };
}

const idIn = (uri: string): string => decodeURIComponent(new URL(uri, NANGO_BASE).pathname.split('/').pop()!);

export function setupNango(): void {
    const nango = nock(NANGO_BASE, { reqheaders: { authorization: `Bearer ${NANGO_KEY}` } }).persist();

    nango.post('/connections').reply(201, (_uri, body) => {
        const connection = body as HeldConnection;
        held.set(connection.connection_id, connection);
        return {};
    });
    nango.post('/connect/sessions').reply(201, (_uri, body) => {
        const asked = body as { tags: Record<string, string>; allowed_integrations: string[]; webhook_url_override?: string };
        links.push({ provider_config_key: asked.allowed_integrations[0]!, tags: asked.tags, webhookUrl: asked.webhook_url_override });
        return { data: { connect_link: 'https://connect.nango.bdd/session', expires_at: new Date(Date.now() + 30 * 60_000).toISOString() } };
    });
    nango
        .get('/connections')
        .query(true)
        .reply(200, (uri) => {
            const wanted = new URL(uri, NANGO_BASE).searchParams.get('tags[refrev_connection_id]');
            return { connections: [...held.values()].filter(isOf(wanted ?? '')) };
        });
    nango
        .get(/^\/connections\/[^/?]+/)
        .query(true)
        .reply((uri) => {
            const connection = held.get(idIn(uri));
            return connection ? [200, { ...connection, errors: [] }] : [404, { error: { code: 'not_found' } }];
        });
    nango
        .delete(/^\/connections\/[^/?]+/)
        .query(true)
        .reply((uri) => [held.delete(idIn(uri)) ? 200 : 404, {}]);

    for (const method of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']) {
        nango
            .intercept(/^\/proxy\//, method)
            .query(true)
            .reply(function (uri, body) {
                const path = uri.replace(/^\/proxy/, '');
                proxied.push({ connectionId: String(this.req.headers['connection-id']), method, path, body });
                return refusal ? [refusal, {}] : [200, answerOfProvider(path, method)];
            });
    }
}
