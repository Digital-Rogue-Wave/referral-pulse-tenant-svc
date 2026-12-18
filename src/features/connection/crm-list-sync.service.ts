import { HttpStatus, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ulid } from 'ulid';

import { httpStatusOf } from '@common/clients/nango.client';
import { ServiceTokenProvider } from '@common/clients/service-token.provider';
import { BaseException } from '@common/exceptions/base.exceptions';
import { HttpClientService } from '@common/http/http-client.service';
import { AppLoggerService } from '@common/logging/app-logger.service';
import type { AllConfigType } from '@config/config.type';
import { ConnectionProps, ConnectionProvider, ConnectionStatus, CrmListResponse, CrmSyncDto, CrmSyncResponse, PURPOSE_OF } from '@domains/connection';

import { ConnectionService } from './connection.service';
import { NangoConnections } from './nango-connections';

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
        const connection = await this.activeCrm(connectionId);
        const ref = this.nango.refOf(connection.provider, connection.config as Record<string, unknown>);
        if (!ref) {
            throw notActive();
        }
        return this.nango.hubSpotLists(ref);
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
        const connection = await this.activeCrm(connectionId);
        const importId = ulid();
        await this.handOver({
            import_id: importId,
            tenant_id: connection.tenantId,
            connection_id: connection.id,
            provider: connection.provider,
            list_id: dto.listId,
            campaign_id: dto.campaignId,
            requested_by: requestedBy
        });
        this.logger.log('CRM list sync started', { connectionId, importId, campaignId: dto.campaignId });
        return { importId };
    }

    private async activeCrm(id: string): Promise<ConnectionProps> {
        const connection = await this.connections.findLive(id);
        if (PURPOSE_OF[connection.provider as ConnectionProvider] !== 'crm') {
            throw new BaseException('invalid_request', `A ${connection.provider} connection has no contact lists`, HttpStatus.BAD_REQUEST);
        }
        if (connection.provider !== ConnectionProvider.HUBSPOT) {
            throw new BaseException('invalid_request', 'Contact lists are available for HubSpot only', HttpStatus.BAD_REQUEST);
        }
        if (connection.status !== ConnectionStatus.ACTIVE) {
            throw notActive();
        }
        return connection;
    }

    private async handOver(sync: Record<string, string>): Promise<void> {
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
