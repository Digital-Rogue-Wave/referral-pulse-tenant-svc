import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import type { AllConfigType } from '@config/config.type';
import type { IHttpRequestOptions } from '@app/types';
import { HttpClientService } from '@common/http/http-client.service';

/** A connection in Nango: its id there and the integration (`provider_config_key`) it belongs to. */
export interface NangoConnectionRef {
    connectionId: string;
    providerConfigKey: string;
}

export type NangoCredentials = { type: 'API_KEY'; apiKey: string } | { type: 'BASIC'; username: string; password: string };

/** What Nango holds about a connection. `credentials` is the refreshed token of an OAuth one, the key of an imported one. */
export interface NangoConnection {
    connection_id: string;
    provider_config_key: string;
    tags?: Record<string, string>;
    connection_config?: Record<string, unknown>;
    credentials?: { access_token?: string; apiKey?: string; username?: string };
    /** Filled when Nango could no longer refresh the token: the account has to be connected again. */
    errors?: unknown[];
}

export interface NangoConnectLink {
    url: string;
    /** The session token the dashboard opens Nango's sign-in screen with (v5.7 API §3.16 `connect-session`). */
    token: string;
    expiresAt: Date;
}

const TIMEOUT_MS = 10_000;

/**
 * Nango's REST API (MVP decision of 2026-12-12: third-party integrations go through Nango). It holds the provider
 * credentials and refreshes the OAuth tokens. Calls are made once: several of them create something at the provider.
 */
@Injectable()
export class NangoClient {
    constructor(
        private readonly http: HttpClientService,
        private readonly config: ConfigService<AllConfigType>
    ) {}

    /** Stores a key the tenant gave us. */
    async importConnection(
        ref: NangoConnectionRef,
        credentials: NangoCredentials,
        connectionConfig: Record<string, string>,
        tags: Record<string, string>
    ): Promise<void> {
        await this.http.post(
            `${this.baseUrl()}/connections`,
            {
                provider_config_key: ref.providerConfigKey,
                connection_id: ref.connectionId,
                credentials,
                connection_config: connectionConfig,
                tags
            },
            this.options()
        );
    }

    /** The hosted page on which the tenant authorises us at the provider; `tags` identify the connection it creates. */
    async createConnectLink(providerConfigKey: string, tags: Record<string, string>, webhookUrl?: string): Promise<NangoConnectLink> {
        return this.connectLink('/connect/sessions', {
            tags,
            allowed_integrations: [providerConfigKey],
            ...(webhookUrl ? { webhook_url_override: webhookUrl } : {})
        });
    }

    /** Same page for a connection that exists: it keeps its id and gets new credentials. */
    async createReconnectLink(ref: NangoConnectionRef): Promise<NangoConnectLink> {
        return this.connectLink('/connect/sessions/reconnect', { connection_id: ref.connectionId, integration_id: ref.providerConfigKey });
    }

    /** Null when Nango has no such connection. */
    async findConnection(ref: NangoConnectionRef): Promise<NangoConnection | null> {
        try {
            const response = await this.http.get<NangoConnection>(
                `${this.baseUrl()}/connections/${encodeURIComponent(ref.connectionId)}`,
                this.options({}, { provider_config_key: ref.providerConfigKey })
            );
            return response.data;
        } catch (error) {
            if (httpStatusOf(error) === 404) {
                return null;
            }
            throw error;
        }
    }

    /** The connection a connect link created, found by the tag the link was given. */
    async findByTag(providerConfigKey: string, tag: string, value: string): Promise<NangoConnectionRef | null> {
        const response = await this.http.get<{ connections: { connection_id: string; provider_config_key: string }[] }>(
            `${this.baseUrl()}/connections`,
            this.options({}, { [`tags[${tag}]`]: value })
        );
        const found = response.data.connections.find((connection) => connection.provider_config_key === providerConfigKey);
        return found ? { connectionId: found.connection_id, providerConfigKey } : null;
    }

    async deleteConnection(ref: NangoConnectionRef): Promise<void> {
        await this.http.delete(
            `${this.baseUrl()}/connections/${encodeURIComponent(ref.connectionId)}`,
            this.options({}, { provider_config_key: ref.providerConfigKey })
        );
    }

    /** Calls the provider's own API, `path` being the provider's; its status and body come back unchanged. */
    async proxy<T>(ref: NangoConnectionRef, method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, body?: unknown): Promise<T> {
        const url = `${this.baseUrl()}/proxy${path}`;
        const options = this.options({
            'Provider-Config-Key': ref.providerConfigKey,
            'Connection-Id': ref.connectionId,
            ...(typeof body === 'string' ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {})
        });
        switch (method) {
            case 'GET':
                return (await this.http.get<T>(url, options)).data;
            case 'POST':
                return (await this.http.post<T>(url, body, options)).data;
            case 'PUT':
                return (await this.http.put<T>(url, body, options)).data;
            case 'PATCH':
                return (await this.http.patch<T>(url, body, options)).data;
            case 'DELETE':
                return (await this.http.delete<T>(url, options)).data;
        }
    }

    private async connectLink(path: string, body: object): Promise<NangoConnectLink> {
        const response = await this.http.post<{ data: { token: string; connect_link: string; expires_at: string } }>(
            `${this.baseUrl()}${path}`,
            body,
            this.options()
        );
        const { token, connect_link: url, expires_at: expiresAt } = response.data.data;
        return { url, token, expiresAt: new Date(expiresAt) };
    }

    /** No shared breaker: one tenant's refused key must not stop the other tenants' calls to the same host. */
    private options(headers: Record<string, string> = {}, params?: Record<string, string>): IHttpRequestOptions {
        return { headers: { ...this.authorization(), ...headers }, params, timeout: TIMEOUT_MS, retries: 0, skipCircuitBreaker: true };
    }

    private baseUrl(): string {
        return this.config.getOrThrow('nango.baseUrl', { infer: true });
    }

    private authorization(): Record<string, string> {
        const apiKey = this.config.get('nango.apiKey', { infer: true });
        if (!apiKey) {
            throw new Error('NANGO_API_KEY is not set');
        }
        return { Authorization: `Bearer ${apiKey}` };
    }
}

export const httpStatusOf = (error: unknown): number | undefined => (error as { response?: { status?: number } } | null)?.response?.status;
