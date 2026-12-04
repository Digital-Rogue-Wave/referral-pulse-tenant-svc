import { Body, Controller, Get, HttpCode, HttpStatus, Patch } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';

import type { IAuthenticatedUser } from '@app/types';
import { CurrentUser } from '@common/auth/current-user.decorator';
import { RequirePermission } from '@common/auth/require-permission.decorator';
import { TenantSettingsResponse, UpdateTenantSettingsDto } from '@domains/tenant';

import { TenantService } from '../tenant.service';

/**
 * The Owner settings — v5.2 API §3.17 `PATCH /v1/tenant/settings`: billing country, legal address, VAT id and
 * raw-data retention (6–36 months). JSON through the global validation pipe; `tenant:settings` is Owner-only and
 * live-checked; every change is one audited `tenant.settings_updated` (Event Model §5.11).
 */
@ApiTags('Tenant settings')
@ApiBearerAuth()
@Controller({ path: 'tenant/settings', version: '1' })
export class TenantSettingsController {
    constructor(private readonly tenantService: TenantService) {}

    @ApiOperation({ summary: 'The Owner settings that apply, and whether the invitation channel is explicit or the platform default' })
    @ApiOkResponse({ type: TenantSettingsResponse })
    @RequirePermission('tenant:read')
    @HttpCode(HttpStatus.OK)
    @Get()
    async get(): Promise<TenantSettingsResponse> {
        return this.tenantService.getSettings();
    }

    @ApiOperation({ summary: 'Change the Owner settings (Owner only)' })
    @ApiOkResponse({ type: TenantSettingsResponse })
    @RequirePermission('tenant:settings')
    @HttpCode(HttpStatus.OK)
    @Patch()
    async update(@Body() dto: UpdateTenantSettingsDto, @CurrentUser() user: IAuthenticatedUser): Promise<TenantSettingsResponse> {
        return this.tenantService.updateSettings(dto, user);
    }
}
