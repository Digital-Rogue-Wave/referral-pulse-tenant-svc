import { HttpStatus, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ulid } from 'ulid';

import { httpStatusOf } from '@common/clients/nango.client';
import { ServiceTokenProvider } from '@common/clients/service-token.provider';
import { BaseException } from '@common/exceptions/base.exceptions';
import { HttpClientService } from '@common/http/http-client.service';
import { AppLoggerService } from '@common/logging/app-logger.service';
import type { AllConfigType } from '@config/config.type';
import { ConnectionProps, ConnectionProvider, ConnectionStatus, CrmListResponse, CrmSyncDto, CrmSyncResponse } from '@domains/connection';

import { ConnectionService } from './connection.service';
import { NangoConnections } from './nango-connections';

/** v5.7 API §3.16: the OAuth Connections whose lists are read live (Salesforce is Lot 1; Kit and MailerLite are typed in). */
const LISTED_PROVIDERS: ReadonlySet<string> = new Set([ConnectionProvider.HUBSPOT, ConnectionProvider.PIPEDRIVE, ConnectionProvider.MAILCHIMP]);
/** v5.7 API §3.16: the CRMs a list is synced from into a campaign, every 6 hours. */
const SYNCED_PROVIDERS: ReadonlySet<string> = new Set([ConnectionProvider.HUBSPOT, ConnectionProvider.PIPEDRIVE]);

/**
 * Enrolling a CRM list into a campaign (v5.5 US1.5.11). This service owns the connection, so it lists and starts;
 * notification-service reads the list and publishes each contact as `contact.received`.
 */
@Injectable()
export class CrmListSyncService {
    constructor(
        private readonly connections: ConnectionService,
        private readonly nango: NangoConnections,
        private readonly http: HttpClientService,
        private readonly tokens: ServiceTokenProvider,
        private readonly config: ConfigService<AllConfigType>,
        private readonly logger: AppLoggerService
    ) {
        this.logger.setContext(CrmListSyncService.name);
    }

    async lists(connectionId: string): Promise<CrmListResponse[]> {
        const connection = await this.active(connectionId, LISTED_PROVIDERS);
        const ref = this.nango.refOf(connection.provider, connection.config as Record<string, unknown>);
        if (!ref) {
            throw notActive();
        }
        switch (connection.provider) {
            case ConnectionProvider.PIPEDRIVE:
                return this.nango.pipedriveLists(ref);
            case ConnectionProvider.MAILCHIMP:
                return this.nango.mailchimpLists(ref);
            default:
                return this.nango.hubSpotLists(ref);
        }
    }

    async start(connectionId: string, dto: CrmSyncDto, requestedBy: string): Promise<CrmSyncResponse> {
        if (!dto.lawfulBasisConfirmed) {
            throw new BaseException(
                'lawful_basis_required',
                'Confirm that you have a lawful basis to contact the people on this list',
                HttpStatus.UNPROCESSABLE_ENTITY,
                'lawful_basis_confirmed'
            );
        }
        const connection = await this.active(connectionId, SYNCED_PROVIDERS);
        const importId = ulid();
        await this.handOver({
            import_id: importId,
            tenant_id: connection.tenantId,
            connection_id: connection.id,
            provider: connection.provider,
            list_id: dto.listId,
            campaign_id: dto.campaignId,
            attribute_mapping: dto.attributeMapping ?? {},
            requested_by: requestedBy
        });
        this.logger.log('CRM list sync started', { connectionId, importId, campaignId: dto.campaignId });
        return { importId };
    }

    /** v5.7 API §3.16: stops the standing sync; notification-service runs it, so it stops it. */
    async stop(connectionId: string, importId: string): Promise<void> {
        await this.active(connectionId, SYNCED_PROVIDERS);
        const { url, timeout } = this.config.getOrThrow('services', { infer: true }).notifications;
        try {
            await this.http.delete(`${url}/api/v1/internal/crm-list-syncs/${encodeURIComponent(importId)}`, {
                headers: { Authorization: await this.tokens.authorization() },
                timeout,
                retries: 0
            });
        } catch (error) {
            if (httpStatusOf(error) === HttpStatus.NOT_FOUND) {
                throw new BaseException('not_found', 'No such sync on this connection', HttpStatus.NOT_FOUND, 'import_id');
            }
            this.logger.error('A CRM list sync could not be stopped', undefined, { status: httpStatusOf(error) });
            throw new BaseException('service_unavailable', 'The sync could not be stopped; try again', HttpStatus.SERVICE_UNAVAILABLE);
        }
    }

    private async active(id: string, providers: ReadonlySet<string>): Promise<ConnectionProps> {
        const connection = await this.connections.findLive(id);
        if (!providers.has(connection.provider)) {
            throw new BaseException('invalid_request', `A ${connection.provider} connection has no lists to read here`, HttpStatus.BAD_REQUEST);
        }
        if (connection.status !== ConnectionStatus.ACTIVE) {
            throw notActive();
        }
        return connection;
    }

    private async handOver(sync: Record<string, unknown>): Promise<void> {
        const { url, timeout } = this.config.getOrThrow('services', { infer: true }).notifications;
        try {
            await this.http.post(`${url}/api/v1/internal/crm-list-syncs`, sync, {
                headers: { Authorization: await this.tokens.authorization() },
                timeout,
                retries: 0
            });
        } catch (error) {
            if (httpStatusOf(error) === HttpStatus.UNPROCESSABLE_ENTITY) {
                throw new BaseException(
                    'campaign_not_accepting_enrollments',
                    'This campaign is not accepting enrollments',
                    HttpStatus.UNPROCESSABLE_ENTITY,
                    'campaign_id'
                );
            }
            this.logger.error('A CRM list sync could not be handed over', undefined, { status: httpStatusOf(error) });
            throw new BaseException('service_unavailable', 'The sync could not be started; try again', HttpStatus.SERVICE_UNAVAILABLE);
        }
    }
}

const notActive = (): BaseException => new BaseException('state_conflict', 'The connection is not active; test it first', HttpStatus.CONFLICT);
