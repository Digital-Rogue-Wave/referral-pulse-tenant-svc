import { Controller, HttpCode, HttpStatus, Param, Post, VERSION_NEUTRAL } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiProperty, ApiTags } from '@nestjs/swagger';

import type { IAuthenticatedUser } from '@app/types';
import { CurrentUser } from '@common/auth/current-user.decorator';
import { PlatformAdmin } from '@common/auth/require-permission.decorator';

import { PlatformAccessService } from './platform-access.service';

class PlatformAccessTokenResponse {
    @ApiProperty()
    token!: string;

    @ApiProperty()
    expiresAt!: Date;
}

@ApiTags('Platform - Tenants')
@ApiBearerAuth()
@PlatformAdmin()
@Controller({ path: 'platform/v1/tenants', version: VERSION_NEUTRAL })
export class PlatformAccessController {
    constructor(private readonly platformAccess: PlatformAccessService) {}

    @ApiOperation({ summary: 'A 15-minute token with which this Super Admin reaches the ordinary endpoints of one tenant' })
    @ApiOkResponse({ type: PlatformAccessTokenResponse })
    @HttpCode(HttpStatus.OK)
    @Post(':id/access-token')
    async grant(@Param('id') id: string, @CurrentUser() user: IAuthenticatedUser): Promise<PlatformAccessTokenResponse> {
        return this.platformAccess.grant(id, user);
    }
}
