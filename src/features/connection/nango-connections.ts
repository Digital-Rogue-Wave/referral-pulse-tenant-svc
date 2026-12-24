import { HttpStatus, Injectable } from '@nestjs/common';
import { ulid } from 'ulid';

import { httpStatusOf, NangoClient, NangoConnection, NangoConnectionRef, NangoConnectLink, NangoCredentials } from '@common/clients/nango.client';
import { BaseException } from '@common/exceptions/base.exceptions';
import { AppLoggerService } from '@common/logging/app-logger.service';
import { ConnectionProvider, ConnectionPurpose, CrmListResponse, OutboundCredentials, PURPOSE_OF } from '@domains/connection';

import { CheckFailure, failureOf, invalidCredentials } from './connection-check';

type Config = Record<string, unknown>;

/** The tag that ties a connection in Nango to ours; a connect link carries it and Nango keeps it on what it creates. */
const CONNECTION_TAG = 'refrev_connection_id';
const TENANT_TAG = 'refrev_tenant_id';

/** Providers the tenant authorises on Nango's hosted page. */
const AUTHORISED_BY_LINK: ReadonlySet<string> = new Set<ConnectionProvider>([
    ConnectionProvider.HUBSPOT,
    ConnectionProvider.SALESFORCE,
    ConnectionProvider.TREMENDOUS,
    // v5.7 API §3.16 OAuth Connections.
    ConnectionProvider.PIPEDRIVE,
    ConnectionProvider.MAILCHIMP,
    ConnectionProvider.TYPEFORM,
    ConnectionProvider.SURVEYMONKEY
]);

const HUBSPOT_PAGE_SIZE = 500;
const HUBSPOT_CONTACTS = '0-1';
/** 10 000 lists: far above any real account, it only stops a page cursor that never ends. */
const MAX_LIST_PAGES = 20;

interface PipedriveFilters {
    data: { id: number; name: string }[] | null;
}

interface MailchimpLists {
    lists: { id: string; name: string; stats?: { member_count?: number } }[];
}

/** Mailchimp's maximum page; an account rarely holds more audiences than this. */
const MAILCHIMP_PAGE_SIZE = 1000;

interface HubSpotLists {
    lists: { listId: string; name: string; objectTypeId?: string; additionalProperties?: Record<string, string> }[];
    hasMore?: boolean;
    offset?: number;
}

export const isAuthorisedByLink = (provider: string): boolean => AUTHORISED_BY_LINK.has(provider);

/** Nango holds the outbound credential of every billing provider, CRM and Tremendous; we seal the others ourselves. */
export const isHeldByNango = (provider: string): boolean =>
    isAuthorisedByLink(provider) || PURPOSE_OF[provider as ConnectionProvider] === ConnectionPurpose.BILLING;

/** The connections whose outbound credential Nango holds: we keep only the id Nango knows each one by. */
@Injectable()
export class NangoConnections {
    constructor(
        private readonly nango: NangoClient,
        private readonly logger: AppLoggerService
    ) {
        this.logger.setContext(NangoConnections.name);
    }

    refOf(provider: string, config: Config): NangoConnectionRef | null {
        return typeof config.nangoConnectionId === 'string'
            ? { connectionId: config.nangoConnectionId, providerConfigKey: integrationOf(provider, config) }
            : null;
    }

    /** Hands a billing provider's restricted key to Nango, under a new id each time so the key in use stays until we switch. */
    async importKey(provider: ConnectionProvider, key: string, config: Config, owner: { id: string; tenantId: string }): Promise<string> {
        const connectionId = ulid();
        await this.orUnavailable(() =>
            this.nango.importConnection(
                { connectionId, providerConfigKey: integrationOf(provider, config) },
                credentialsOf(provider, key),
                connectionConfigOf(provider, config),
                { [CONNECTION_TAG]: owner.id, [TENANT_TAG]: owner.tenantId }
            )
        );
        return connectionId;
    }

    /** A CRM's webhooks are forwarded by Nango to the connection's own receiver URL. */
    async connectLink(provider: string, config: Config, owner: { id: string; tenantId: string }): Promise<NangoConnectLink> {
        const bound = this.refOf(provider, config);
        return this.orUnavailable(() =>
            bound
                ? this.nango.createReconnectLink(bound)
                : // NANGO CLOUD ONLY (event-svc MANUAL-INTEGRATIONS.md #11): a CRM's link named its receiver as Nango's webhook URL
                  // (`webhook_url_override`); self-hosted Nango sends no webhooks and refuses the field (400).
                  // PURPOSE_OF[provider as ConnectionProvider] === ConnectionPurpose.CRM ? inboundUrl : undefined
                  this.nango.createConnectLink(integrationOf(provider, config), { [CONNECTION_TAG]: owner.id, [TENANT_TAG]: owner.tenantId })
        );
    }

    /** The connection the tenant's link created, once they have used it. */
    async findAuthorised(provider: string, config: Config, connectionId: string): Promise<string | null> {
        const found = await this.orUnavailable(() => this.nango.findByTag(integrationOf(provider, config), CONNECTION_TAG, connectionId));
        return found?.connectionId ?? null;
    }

    /** Whether the Nango connection a caller names was created for this connection of ours. */
    async belongsTo(provider: string, config: Config, nangoConnectionId: string, connectionId: string): Promise<boolean> {
        const ref = { connectionId: nangoConnectionId, providerConfigKey: integrationOf(provider, config) };
        const connection = await this.orUnavailable(() => this.nango.findConnection(ref));
        return connection?.tags?.[CONNECTION_TAG] === connectionId;
    }

    async credentials(ref: NangoConnectionRef): Promise<OutboundCredentials> {
        const connection = await this.orUnavailable(() => this.nango.findConnection(ref));
        const apiKey = connection?.credentials?.access_token ?? connection?.credentials?.apiKey ?? connection?.credentials?.username;
        return apiKey ? { apiKey } : {};
    }

    /** Best effort: the connection is already unusable on our side. */
    async remove(ref: NangoConnectionRef): Promise<void> {
        try {
            await this.nango.deleteConnection(ref);
        } catch (error) {
            this.logger.warn('A connection is still in Nango and must be deleted there', { ...ref, status: httpStatusOf(error) });
        }
    }

    async check(provider: string, ref: NangoConnectionRef): Promise<CheckFailure | null> {
        let connection: NangoConnection | null;
        try {
            connection = await this.nango.findConnection(ref);
        } catch (error) {
            // 424: Nango could not refresh the token. Any other refusal is about Nango, not about the tenant's account.
            return httpStatusOf(error) === 424 ? invalidCredentials('The authorisation has expired; connect the account again') : failureOf(null);
        }
        if (!connection || connection.errors?.length) {
            return invalidCredentials('The authorisation has expired; connect the account again');
        }
        try {
            await this.probe(provider, ref);
            return null;
        } catch (error) {
            return failureOf(error);
        }
    }

    /** The contact lists of a HubSpot account, read live. */
    async hubSpotLists(ref: NangoConnectionRef): Promise<CrmListResponse[]> {
        const lists: CrmListResponse[] = [];
        let offset = 0;
        for (let page = 0; page < MAX_LIST_PAGES; page++) {
            const found = await this.orUnavailable(() =>
                this.nango.proxy<HubSpotLists>(ref, 'POST', '/crm/v3/lists/search', {
                    offset,
                    count: HUBSPOT_PAGE_SIZE,
                    additionalProperties: ['hs_list_size']
                })
            );
            lists.push(...found.lists.filter(({ objectTypeId }) => !objectTypeId || objectTypeId === HUBSPOT_CONTACTS).map(toCrmList));
            if (!found.hasMore || !found.offset) {
                break;
            }
            offset = found.offset;
        }
        return lists;
    }

    /** v5.7 API §3.16: Pipedrive's lists are its person filters. */
    async pipedriveLists(ref: NangoConnectionRef): Promise<CrmListResponse[]> {
        const found = await this.orUnavailable(() => this.nango.proxy<PipedriveFilters>(ref, 'GET', '/v1/filters?type=people'));
        return (found.data ?? []).map((filter) => ({ id: String(filter.id), name: filter.name, size: null }));
    }

    /** v5.7 API §3.16: a Mailchimp audience is the list a Newsletter campaign names. */
    async mailchimpLists(ref: NangoConnectionRef): Promise<CrmListResponse[]> {
        const found = await this.orUnavailable(() =>
            this.nango.proxy<MailchimpLists>(
                ref,
                'GET',
                `/3.0/lists?count=${MAILCHIMP_PAGE_SIZE}&fields=lists.id,lists.name,lists.stats.member_count`
            )
        );
        return found.lists.map((list) => ({ id: list.id, name: list.name, size: list.stats?.member_count ?? null }));
    }

    /** One authenticated read; a billing key must also be able to create and delete a coupon (v5.5 US1.5.13). */
    private async probe(provider: string, ref: NangoConnectionRef): Promise<void> {
        switch (provider) {
            case ConnectionProvider.HUBSPOT:
                await this.nango.proxy(ref, 'GET', '/account-info/v3/details');
                return;
            case ConnectionProvider.SALESFORCE:
                await this.nango.proxy(ref, 'GET', '/services/oauth2/userinfo');
                return;
            case ConnectionProvider.TREMENDOUS:
                await this.nango.proxy(ref, 'GET', '/funding_sources');
                return;
            case ConnectionProvider.STRIPE:
                return this.probeStripe(ref);
            case ConnectionProvider.PADDLE:
                return this.probePaddle(ref);
            case ConnectionProvider.CHARGEBEE:
                return this.probeChargebee(ref);
        }
    }

    private async probeStripe(ref: NangoConnectionRef): Promise<void> {
        await this.nango.proxy(ref, 'GET', '/v1/customers?limit=1');
        const coupon = await this.nango.proxy<{ id: string }>(
            ref,
            'POST',
            '/v1/coupons',
            form({ name: TEST_COUPON, percent_off: '1', duration: 'once' })
        );
        await this.nango.proxy(ref, 'DELETE', `/v1/coupons/${encodeURIComponent(coupon.id)}`);
    }

    /** Paddle deletes nothing: an archived discount can no longer be used. */
    private async probePaddle(ref: NangoConnectionRef): Promise<void> {
        await this.nango.proxy(ref, 'GET', '/customers?per_page=1');
        const discount = await this.nango.proxy<{ data: { id: string } }>(ref, 'POST', '/discounts', {
            description: TEST_COUPON,
            type: 'percentage',
            amount: '1'
        });
        await this.nango.proxy(ref, 'PATCH', `/discounts/${encodeURIComponent(discount.data.id)}`, { status: 'archived' });
    }

    private async probeChargebee(ref: NangoConnectionRef): Promise<void> {
        await this.nango.proxy(ref, 'GET', '/api/v2/customers?limit=1');
        const id = `connection-test-${ulid()}`;
        await this.nango.proxy(
            ref,
            'POST',
            '/api/v2/coupons/create_for_items',
            form({
                id,
                name: id,
                discount_type: 'percentage',
                discount_percentage: '1',
                duration_type: 'one_time',
                apply_on: 'invoice_amount'
            })
        );
        await this.nango.proxy(ref, 'POST', `/api/v2/coupons/${id}/delete`);
    }

    /** A failed call as the 503 the caller answers. */
    async orUnavailable<T>(call: () => Promise<T>): Promise<T> {
        try {
            return await call();
        } catch (error) {
            this.logger.error('A Nango call failed', undefined, {
                status: httpStatusOf(error),
                reason: error instanceof Error ? error.message : 'unknown'
            });
            throw new BaseException(
                'service_unavailable',
                'The provider connection service did not answer; try again',
                HttpStatus.SERVICE_UNAVAILABLE
            );
        }
    }
}

const TEST_COUPON = 'Connection test';

const form = (fields: Record<string, string>): string => new URLSearchParams(fields).toString();

const isLive = (config: Config): boolean => config.environment === 'live';

/** The integration ids to create in the Nango environment. */
function integrationOf(provider: string, config: Config): string {
    switch (provider) {
        case ConnectionProvider.STRIPE:
            return 'stripe-api-key';
        case ConnectionProvider.TREMENDOUS:
            return isLive(config) ? 'tremendous' : 'tremendous-sandbox';
        default:
            return provider;
    }
}

/** Stripe and Chargebee take the key as the basic-auth user, with no password. */
const credentialsOf = (provider: ConnectionProvider, key: string): NangoCredentials =>
    provider === ConnectionProvider.PADDLE ? { type: 'API_KEY', apiKey: key } : { type: 'BASIC', username: key, password: '' };

function connectionConfigOf(provider: ConnectionProvider, config: Config): Record<string, string> {
    switch (provider) {
        case ConnectionProvider.PADDLE:
            return { subdomain: isLive(config) ? 'api' : 'sandbox-api' };
        case ConnectionProvider.CHARGEBEE:
            return { subdomain: String(config.site) };
        default:
            return {};
    }
}

function toCrmList(list: HubSpotLists['lists'][number]): CrmListResponse {
    const size = Number(list.additionalProperties?.hs_list_size);
    return { id: list.listId, name: list.name, size: Number.isInteger(size) ? size : null };
}
