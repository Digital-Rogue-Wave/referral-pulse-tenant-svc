import { randomBytes } from 'crypto';

import { HttpStatus, Injectable } from '@nestjs/common';

import { httpStatusOf, NangoClient, NangoConnectionRef } from '@common/clients/nango.client';
import { BaseException } from '@common/exceptions/base.exceptions';
import { AppLoggerService } from '@common/logging/app-logger.service';
import { ConnectionProvider, ConnectionSources } from '@domains/connection';

import { NangoConnections } from './nango-connections';

/** The hidden field that carries the signed participant reference (v5.7 API §3.16, §6.5). */
const REFERENCE_FIELD = 'refrev_ref';
const PAGE_SIZE = 100;

/** The connection a provider's webhook reports to. */
export interface WebhookTarget {
    connectionId: string;
    ref: NangoConnectionRef;
    inboundUrl: string;
}

/** What the provider says about a form or list. */
export interface SourceFacts {
    /** The form's public address up to the value of the reference, which Event Ingestion appends. */
    surveyLink: string | null;
    /** Null when the platform's API does not tell. */
    doubleOptIn: boolean | null;
}

export interface CreatedWebhook {
    webhookId: string;
    /** Null for SurveyMonkey, which signs with the credentials of our own app. */
    signingSecret: string | null;
}

interface MailchimpWebhook {
    id: string;
    url: string;
    signing_secret?: string;
}

const CREATED_BY_PLATFORM: ReadonlySet<string> = new Set([
    ConnectionProvider.TYPEFORM,
    ConnectionProvider.MAILCHIMP,
    ConnectionProvider.SURVEYMONKEY
]);

/** v5.7 API §3.16: on the other tools the Owner creates the webhook in the tool's own settings. */
export const isWebhookCreatedByPlatform = (provider: string): boolean => CREATED_BY_PLATFORM.has(provider);

/** The forms, lists and webhooks of the survey tools and email platforms, called through Nango (v5.7 API §3.16). */
@Injectable()
export class ProviderWebhooks {
    constructor(
        private readonly nango: NangoClient,
        private readonly connections: NangoConnections,
        private readonly logger: AppLoggerService
    ) {
        this.logger.setContext(ProviderWebhooks.name);
    }

    /** Null when the provider has no such form or list, or the form has no public address. */
    async read(provider: string, ref: NangoConnectionRef | null, sourceId: string): Promise<SourceFacts | null> {
        if (provider === ConnectionProvider.TALLY) {
            return survey(`https://tally.so/r/${encodeURIComponent(sourceId)}`, '?');
        }
        if (!ref || !isWebhookCreatedByPlatform(provider)) {
            // Kit and MailerLite: their API says nothing about double opt-in.
            return { surveyLink: null, doubleOptIn: null };
        }
        switch (provider) {
            case ConnectionProvider.TYPEFORM:
                return this.readTypeform(ref, sourceId);
            case ConnectionProvider.SURVEYMONKEY:
                return this.readSurveyMonkey(ref, sourceId);
            default:
                return this.readMailchimp(ref, sourceId);
        }
    }

    /** `known` are the sources already served: SurveyMonkey has one webhook per connection, listing all its surveys. */
    async create(provider: string, target: WebhookTarget, sourceId: string, known: ConnectionSources): Promise<CreatedWebhook> {
        return this.connections.orUnavailable(() => {
            switch (provider) {
                case ConnectionProvider.TYPEFORM:
                    return this.createTypeform(target, sourceId);
                case ConnectionProvider.MAILCHIMP:
                    return this.createMailchimp(target, sourceId);
                default:
                    return this.createSurveyMonkey(target, sourceId, known);
            }
        });
    }

    /** Best effort, on revoke: a webhook left behind only gets the receiver's 404. */
    async removeAll(provider: string, ref: NangoConnectionRef, sources: ConnectionSources): Promise<void> {
        const paths = Object.entries(sources).flatMap(([sourceId, { webhookId }]) => (webhookId ? [webhookPath(provider, sourceId, webhookId)] : []));
        for (const path of new Set(paths)) {
            try {
                await this.nango.proxy(ref, 'DELETE', path);
            } catch (error) {
                this.logger.warn('A provider webhook could not be deleted', { provider, path, status: httpStatusOf(error) });
            }
        }
    }

    private async readTypeform(ref: NangoConnectionRef, formId: string): Promise<SourceFacts | null> {
        const form = await this.find<{ _links?: { display?: string } }>(ref, `/forms/${encodeURIComponent(formId)}`);
        // Typeform reads its hidden fields from the fragment.
        return form?._links?.display ? survey(form._links.display, '#') : null;
    }

    private async readSurveyMonkey(ref: NangoConnectionRef, surveyId: string): Promise<SourceFacts | null> {
        const collectors = await this.find<{ data?: { type?: string; status?: string; url?: string }[] }>(
            ref,
            `/v3/surveys/${encodeURIComponent(surveyId)}/collectors?include=type,status,url&per_page=${PAGE_SIZE}`
        );
        const webLink = collectors?.data?.find(({ type, status, url }) => type === 'weblink' && status === 'open' && url);
        return webLink?.url ? survey(webLink.url, '?') : null;
    }

    private async readMailchimp(ref: NangoConnectionRef, listId: string): Promise<SourceFacts | null> {
        const list = await this.find<{ double_optin?: boolean }>(ref, `/3.0/lists/${encodeURIComponent(listId)}?fields=id,double_optin`);
        return list && { surveyLink: null, doubleOptIn: list.double_optin ?? null };
    }

    private async createTypeform({ connectionId, ref, inboundUrl }: WebhookTarget, formId: string): Promise<CreatedWebhook> {
        const webhookId = webhookName(connectionId);
        const signingSecret = randomBytes(32).toString('hex');
        await this.nango.proxy(ref, 'PUT', webhookPath(ConnectionProvider.TYPEFORM, formId, webhookId), {
            enabled: true,
            url: inboundUrl,
            secret: signingSecret,
            verify_ssl: true,
            event_types: { form_response: true }
        });
        return { webhookId, signingSecret };
    }

    /** Mailchimp shows the secret once: a webhook of ours whose secret was not kept is replaced. */
    private async createMailchimp({ ref, inboundUrl }: WebhookTarget, listId: string): Promise<CreatedWebhook> {
        const path = `/3.0/lists/${encodeURIComponent(listId)}/webhooks`;
        const { webhooks } = await this.nango.proxy<{ webhooks: MailchimpWebhook[] }>(ref, 'GET', path);
        for (const { id } of webhooks.filter(({ url }) => url === inboundUrl)) {
            await this.nango.proxy(ref, 'DELETE', webhookPath(ConnectionProvider.MAILCHIMP, listId, id));
        }
        const created = await this.nango.proxy<MailchimpWebhook>(ref, 'POST', path, {
            url: inboundUrl,
            events: { subscribe: true, unsubscribe: true, cleaned: true, profile: false, upemail: false, campaign: false },
            sources: { user: true, admin: true, api: true }
        });
        if (!created.signing_secret) {
            throw new Error('Mailchimp returned no signing_secret');
        }
        return { webhookId: created.id, signingSecret: created.signing_secret };
    }

    /** SurveyMonkey refuses a second webhook with the same address, so a further survey joins the connection's own one. */
    private async createSurveyMonkey(
        { connectionId, ref, inboundUrl }: WebhookTarget,
        surveyId: string,
        known: ConnectionSources
    ): Promise<CreatedWebhook> {
        const name = webhookName(connectionId);
        const served = Object.keys(known).filter((id) => known[id]?.webhookId);
        const webhook = {
            name,
            event_type: 'response_completed',
            object_type: 'survey',
            object_ids: [...new Set([...served, surveyId])],
            subscription_url: inboundUrl
        };
        const { data } = await this.nango.proxy<{ data: { id: string; name: string }[] }>(ref, 'GET', `/v3/webhooks?per_page=${PAGE_SIZE}`);
        const existing = data.find((candidate) => candidate.name === name);
        const { id } = existing
            ? await this.nango.proxy<{ id: string }>(ref, 'PATCH', webhookPath(ConnectionProvider.SURVEYMONKEY, surveyId, existing.id), webhook)
            : await this.nango.proxy<{ id: string }>(ref, 'POST', '/v3/webhooks', webhook);
        return { webhookId: String(id), signingSecret: null };
    }

    private find<T>(ref: NangoConnectionRef, path: string): Promise<T | null> {
        return this.connections.orUnavailable(async () => {
            try {
                return await this.nango.proxy<T>(ref, 'GET', path);
            } catch (error) {
                if (httpStatusOf(error) === HttpStatus.NOT_FOUND) {
                    return null;
                }
                throw error;
            }
        });
    }
}

export const notAuthorised = (): BaseException =>
    new BaseException('connection_not_authorised', 'The account is not authorised yet: open the connect link', HttpStatus.CONFLICT);

const webhookName = (connectionId: string): string => `refrev-${connectionId.toLowerCase()}`;

const survey = (url: string, separator: '?' | '#'): SourceFacts => ({
    surveyLink: `${url}${url.includes(separator) ? '&' : separator}${REFERENCE_FIELD}=`,
    doubleOptIn: null
});

function webhookPath(provider: string, sourceId: string, webhookId: string): string {
    const [source, webhook] = [encodeURIComponent(sourceId), encodeURIComponent(webhookId)];
    switch (provider) {
        case ConnectionProvider.TYPEFORM:
            return `/forms/${source}/webhooks/${webhook}`;
        case ConnectionProvider.MAILCHIMP:
            return `/3.0/lists/${source}/webhooks/${webhook}`;
        default:
            return `/v3/webhooks/${webhook}`;
    }
}
