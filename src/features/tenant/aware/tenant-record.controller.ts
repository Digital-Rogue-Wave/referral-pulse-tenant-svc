import { Body, Controller, Get, HttpCode, HttpStatus, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';

import type { IAuthenticatedUser } from '@app/types';
import { CurrentUser } from '@common/auth/current-user.decorator';
import { LiveCheck, RequirePermission } from '@common/auth/require-permission.decorator';
import { AllowClosingTenant, AllowTrialLockedTenant } from '@common/auth/tenant-access.guard';
import { RequiresRecentAuthentication } from '@common/auth/recent-authentication.guard';
import { LogoUploadDto, LogoUploadResponse, TenantClosureResponse, TenantRecordResponse, WidgetSigningSecretsResponse } from '@domains/tenant';

import { BrandLogoService } from '../brand-logo.service';
import { TenantService } from '../tenant.service';
import { WidgetSecretService } from '../widget-secret.service';

/**
 * v5.2 API §3.17 "Tenant settings and widget signing secret": the tenant record and the widget signing
 * secrets. The settings PATCH lives in `TenantSettingsController` under the same path.
 */
@ApiTags('Tenant settings')
@ApiBearerAuth()
@Controller({ path: 'tenant', version: '1' })
export class TenantRecordController {
    constructor(
        private readonly tenantService: TenantService,
        private readonly widgetSecrets: WidgetSecretService,
        private readonly brandLogos: BrandLogoService
    ) {}

    @ApiOperation({ summary: 'The tenant record: name, slug, plan, verification status, billing country, retention, data region' })
    @ApiOkResponse({ type: TenantRecordResponse })
    @RequirePermission('tenant:read')
    @AllowTrialLockedTenant()
    @HttpCode(HttpStatus.OK)
    @Get()
    async get(): Promise<TenantRecordResponse> {
        return this.tenantService.getRecord();
    }

    /**
     * v5.3 API §3.17 / R-ACT-12: the Owner closes the account (live Keto, recent authentication). `closing` opens a
     * 30-day read-and-export window; then every service deletes the tenant's data (`tenant.closed`).
     */
    @ApiOperation({ summary: 'Close the account: a 30-day read-and-export window, then the data is deleted' })
    @ApiOkResponse({ type: TenantClosureResponse })
    @RequirePermission('tenant:settings')
    @LiveCheck()
    @HttpCode(HttpStatus.OK)
    @RequiresRecentAuthentication()
    @Post('close')
    async close(@CurrentUser() user: IAuthenticatedUser): Promise<TenantClosureResponse> {
        return this.tenantService.close(user);
    }

    @ApiOperation({ summary: 'Cancel the closure during the export window' })
    @ApiOkResponse({ type: TenantClosureResponse })
    @RequirePermission('tenant:settings')
    @AllowClosingTenant()
    @HttpCode(HttpStatus.OK)
    @Post('close/cancel')
    async cancelClosure(@CurrentUser() user: IAuthenticatedUser): Promise<TenantClosureResponse> {
        return this.tenantService.cancelClosure(user);
    }

    /** v5.5 US1.7.7: the dashboard PUTs the file to `upload_url`, then sends `public_url` as `brand.logo_url`. */
    @ApiOperation({ summary: 'A pre-signed URL, valid 5 minutes, to upload the logo (PNG, SVG or JPEG, 1 MB at most)' })
    @ApiOkResponse({ type: LogoUploadResponse })
    @RequirePermission('tenant:settings')
    @LiveCheck()
    @HttpCode(HttpStatus.OK)
    @Post('brand/logo-upload')
    async logoUpload(@Body() dto: LogoUploadDto): Promise<LogoUploadResponse> {
        return this.brandLogos.prepareUpload(dto);
    }

    /** US1.5.5: the one or two active secrets with their `kid`, in full. Owner only, checked live; every read is audited. */
    @ApiOperation({ summary: 'The active widget signing secrets with their kid' })
    @ApiOkResponse({ type: WidgetSigningSecretsResponse })
    @RequirePermission('api_keys:manage')
    @HttpCode(HttpStatus.OK)
    @RequiresRecentAuthentication()
    @Get('widget-secret')
    async getWidgetSecret(@CurrentUser() user: IAuthenticatedUser): Promise<WidgetSigningSecretsResponse> {
        return this.widgetSecrets.reveal(user.tenantId, user.userId);
    }

    /** US1.5.5: a new secret under a new `kid`; the previous one keeps verifying for 7 days. Audited. */
    @ApiOperation({ summary: 'Mint a new widget signing secret; the previous one stays valid for 7 days' })
    @ApiOkResponse({ type: WidgetSigningSecretsResponse })
    @RequirePermission('api_keys:manage')
    @HttpCode(HttpStatus.OK)
    @RequiresRecentAuthentication()
    @Post('widget-secret/rotate')
    async rotateWidgetSecret(@CurrentUser() user: IAuthenticatedUser): Promise<WidgetSigningSecretsResponse> {
        return this.widgetSecrets.rotate(user.tenantId, user.userId);
    }
}
