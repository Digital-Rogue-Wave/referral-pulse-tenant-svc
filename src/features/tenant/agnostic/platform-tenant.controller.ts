import { Body, Controller, Get, HttpCode, HttpStatus, Param, Post, Query, VERSION_NEUTRAL } from '@nestjs/common';
import { RequiresRecentAuthentication } from '@common/auth/recent-authentication.guard';
import { ApiBearerAuth, ApiCreatedResponse, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';

import { AdminCreateTenantDto, AdminTenantCreatedResponse, OwnerSetupResponse, TenantClosureResponse, TenantResponse } from '@domains/tenant';
import { CurrentUser } from '@common/auth/current-user.decorator';
import { PlatformAdmin } from '@common/auth/require-permission.decorator';
import { CursorPage, ListQueryDto } from '@common/http-contract/cursor-page';
import type { IAuthenticatedUser } from '@app/types';

import { AdminTenantService } from '../admin-tenant.service';
import { TenantService } from '../tenant.service';

/**
 * Super Admin tenant management, `/platform/v1/tenants` (v5.3 API §3.17). Platform administrators only
 * (`platform:referralai#admin`); no service capability reaches these routes.
 */
@ApiTags('Platform - Tenants')
@ApiBearerAuth()
@PlatformAdmin()
@Controller({ path: 'platform/v1/tenants', version: VERSION_NEUTRAL })
export class PlatformTenantController {
    constructor(
        private readonly adminTenantService: AdminTenantService,
        private readonly tenantService: TenantService
    ) {}

    @Get()
    @ApiOperation({ summary: 'List every tenant' })
    async list(@Query() query: ListQueryDto): Promise<CursorPage<TenantResponse>> {
        return await this.adminTenantService.list(query);
    }

    @Get(':id')
    @ApiOperation({ summary: 'Read one tenant' })
    @ApiOkResponse({ type: TenantResponse })
    async findOne(@Param('id') id: string): Promise<TenantResponse> {
        return await this.adminTenantService.findOne(id);
    }

    /** v5.3 API §3.17: close a tenant on the client's request — the same flow as `POST /v1/tenant/close`. */
    @Post(':id/close')
    // v5.7 API §2 (register #212): a new one-time code first — a sign-in older than five minutes is refused.
    @RequiresRecentAuthentication()
    @HttpCode(HttpStatus.OK)
    @ApiOperation({ summary: "Close a tenant on the client's request" })
    @ApiOkResponse({ type: TenantClosureResponse })
    async close(@Param('id') id: string, @CurrentUser() user: IAuthenticatedUser): Promise<TenantClosureResponse> {
        return await this.tenantService.closeAsAdmin(id, user);
    }

    /** v5.5 US1.1.7: a new 7-day account-setup link for the Owner. */
    @Post(':id/resend-setup-link')
    @HttpCode(HttpStatus.OK)
    @ApiOperation({ summary: 'Send the Owner a new account-setup link' })
    @ApiOkResponse({ type: OwnerSetupResponse })
    async resendSetupLink(@Param('id') id: string, @CurrentUser() user: IAuthenticatedUser): Promise<OwnerSetupResponse> {
        return await this.adminTenantService.resendSetupLink(id, user.userId);
    }

    @Post()
    @HttpCode(HttpStatus.CREATED)
    @ApiOperation({ summary: 'Create a tenant; its Owner receives an account-setup link by email' })
    @ApiCreatedResponse({ type: AdminTenantCreatedResponse })
    async create(@Body() dto: AdminCreateTenantDto, @CurrentUser() user: IAuthenticatedUser): Promise<AdminTenantCreatedResponse> {
        return await this.adminTenantService.create(dto, user.userId);
    }
}
