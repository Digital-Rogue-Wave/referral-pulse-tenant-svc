import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, Post, Query } from '@nestjs/common';
import { ApiAcceptedResponse, ApiBearerAuth, ApiBody, ApiCreatedResponse, ApiNoContentResponse, ApiOkResponse, ApiTags } from '@nestjs/swagger';

import { CurrentUser } from '@common/auth/current-user.decorator';
import { RequirePermission } from '@common/auth/require-permission.decorator';
import { RequiresRecentAuthentication } from '@common/auth/recent-authentication.guard';
import { CursorPage, ListQueryDto } from '@common/http-contract/cursor-page';
import type { IAuthenticatedUser } from '@app/types';

import {
    ConnectionResponse,
    ConnectionSummaryResponse,
    ConnectionTestResponse,
    ConnectSessionDto,
    ConnectSessionResponse,
    CreateConnectionDto,
    CrmListResponse,
    CrmSyncDto,
    CrmSyncResponse,
    RotateConnectionDto
} from '@domains/connection';

import { ConnectionService } from './connection.service';
import { CrmListSyncService } from './crm-list-sync.service';

/**
 * Connections (v5.5 API §3.16), an Owner resource: writing is `api_keys:manage`, checked live. Reading takes
 * `campaigns:read`, and only who manages connections sees more than the reduced view. The callbacks themselves are received
 * by Event Ingestion, never here.
 */
@ApiTags('Connections')
@ApiBearerAuth()
@Controller({ path: 'connections', version: '1' })
export class ConnectionController {
    constructor(
        private readonly connections: ConnectionService,
        private readonly crmLists: CrmListSyncService
    ) {}

    @ApiBody({ type: CreateConnectionDto })
    @ApiCreatedResponse({ description: 'Connection created, pending verification; inbound ones carry their `inbound_url`', type: ConnectionResponse })
    @RequirePermission('api_keys:manage')
    @HttpCode(HttpStatus.CREATED)
    @RequiresRecentAuthentication()
    @Post()
    async create(@Body() dto: CreateConnectionDto, @CurrentUser() user: IAuthenticatedUser): Promise<ConnectionResponse> {
        return this.connections.create(user.userId, dto);
    }

    @ApiBody({ type: ConnectSessionDto })
    @ApiCreatedResponse({ description: 'v5.7: a 30-minute Nango session for an OAuth Connection', type: ConnectSessionResponse })
    @RequirePermission('api_keys:manage')
    @HttpCode(HttpStatus.CREATED)
    @RequiresRecentAuthentication()
    @Post('connect-session')
    async connectSession(@Body() dto: ConnectSessionDto, @CurrentUser() user: IAuthenticatedUser): Promise<ConnectSessionResponse> {
        return this.connections.connectSession(user.userId, dto);
    }

    @ApiOkResponse({ description: 'A page of connections, newest first (credentials never returned)', type: CursorPage })
    @RequirePermission('campaigns:read')
    @HttpCode(HttpStatus.OK)
    @Get()
    async findAll(@Query() query: ListQueryDto, @CurrentUser() user: IAuthenticatedUser): Promise<CursorPage<ConnectionSummaryResponse>> {
        return this.connections.findAll(query, user);
    }

    @ApiOkResponse({ description: 'One connection (credentials never returned)', type: ConnectionResponse })
    @RequirePermission('campaigns:read')
    @HttpCode(HttpStatus.OK)
    @Get(':id')
    async findOne(@Param('id') id: string, @CurrentUser() user: IAuthenticatedUser): Promise<ConnectionSummaryResponse> {
        return this.connections.findOne(id, user);
    }

    @ApiOkResponse({ description: "The CRM's contact lists, read live", type: [CrmListResponse] })
    @RequirePermission('participants:write')
    @HttpCode(HttpStatus.OK)
    @Get(':id/lists')
    async lists(@Param('id') id: string): Promise<CrmListResponse[]> {
        return this.crmLists.lists(id);
    }

    @ApiNoContentResponse({ description: 'v5.7: the standing sync is stopped' })
    @RequirePermission('participants:write')
    @HttpCode(HttpStatus.NO_CONTENT)
    @Delete(':id/sync/:importId')
    async stopSync(@Param('id') id: string, @Param('importId') importId: string): Promise<void> {
        await this.crmLists.stop(id, importId);
    }

    @ApiBody({ type: CrmSyncDto })
    @ApiAcceptedResponse({ description: 'The list is being enrolled into the campaign', type: CrmSyncResponse })
    @RequirePermission('participants:write')
    @HttpCode(HttpStatus.ACCEPTED)
    @Post(':id/sync')
    async sync(@Param('id') id: string, @Body() dto: CrmSyncDto, @CurrentUser() user: IAuthenticatedUser): Promise<CrmSyncResponse> {
        return this.crmLists.start(id, dto, user.userId || `staff:${user.identityId}`);
    }

    @ApiBody({ type: RotateConnectionDto })
    @ApiOkResponse({ description: 'Credentials replaced; a replaced signing secret is honoured for 24 h', type: ConnectionResponse })
    @RequirePermission('api_keys:manage')
    @HttpCode(HttpStatus.OK)
    @RequiresRecentAuthentication()
    @Post(':id/rotate')
    async rotate(@Param('id') id: string, @Body() dto: RotateConnectionDto, @CurrentUser() user: IAuthenticatedUser): Promise<ConnectionResponse> {
        return this.connections.rotate(id, user.userId, dto);
    }

    @ApiOkResponse({
        description: 'Outbound connectivity check; a failure is a 200 that says why, success activates a pending connection',
        type: ConnectionTestResponse
    })
    @RequirePermission('api_keys:manage')
    @HttpCode(HttpStatus.OK)
    @RequiresRecentAuthentication()
    @Post(':id/test')
    async test(@Param('id') id: string, @CurrentUser() user: IAuthenticatedUser): Promise<ConnectionTestResponse> {
        return this.connections.test(id, user.userId);
    }

    @ApiOkResponse({ description: 'Connection revoked; its callbacks are refused from now on' })
    @RequirePermission('api_keys:manage')
    @HttpCode(HttpStatus.NO_CONTENT)
    @RequiresRecentAuthentication()
    @Delete(':id')
    async revoke(@Param('id') id: string, @CurrentUser() user: IAuthenticatedUser): Promise<void> {
        await this.connections.revoke(id, user.userId);
    }
}
