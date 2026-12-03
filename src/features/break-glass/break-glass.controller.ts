import { Body, Controller, HttpCode, HttpStatus, Param, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiCreatedResponse, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';

import type { IAuthenticatedUser } from '@app/types';
import { CurrentUser } from '@common/auth/current-user.decorator';
import { PlatformAdmin } from '@common/auth/require-permission.decorator';
import { BreakGlassRequestResponse, BreakGlassResponse, OpenBreakGlassDto } from '@domains/break-glass';

import { BreakGlassService } from './break-glass.service';

/**
 * Break-glass (Product Spec R-ACT-02, E1 D17, v5.2 Architecture §2.1). Super Admins only, from the platform console.
 * One Super Admin asks, a second approves; the approved window gives no token by itself: the console then sends
 * `X-Break-Glass-Tenant` with its requests, and the gateway's token exchange turns each one into a short-lived read-only
 * token for that tenant and audits it.
 */
@ApiTags('Admin - Break-glass')
@ApiBearerAuth()
@PlatformAdmin()
@Controller({ path: 'admin/break-glass', version: '1' })
export class BreakGlassController {
    constructor(private readonly breakGlass: BreakGlassService) {}

    @Post()
    @HttpCode(HttpStatus.CREATED)
    @ApiOperation({ summary: "Ask for one hour of audited, read-only access to a tenant's data; a second Super Admin approves it" })
    @ApiCreatedResponse({ type: BreakGlassRequestResponse })
    async request(@Body() dto: OpenBreakGlassDto, @CurrentUser() user: IAuthenticatedUser): Promise<BreakGlassRequestResponse> {
        return this.breakGlass.request(user.identityId as string, dto);
    }

    @Post(':requestId/approve')
    @HttpCode(HttpStatus.OK)
    @ApiOperation({ summary: "Approve another Super Admin's request: their window opens for one hour" })
    @ApiOkResponse({ type: BreakGlassResponse })
    async approve(@Param('requestId') requestId: string, @CurrentUser() user: IAuthenticatedUser): Promise<BreakGlassResponse> {
        return this.breakGlass.approve(user.identityId as string, requestId);
    }
}
