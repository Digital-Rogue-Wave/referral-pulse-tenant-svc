import { Controller, Get, Post, Delete, Body, Param, HttpCode, Header, HttpStatus, Put, Patch, Query } from '@nestjs/common';
import { ApiTags, ApiBearerAuth, ApiCreatedResponse, ApiBody, ApiOkResponse, ApiOperation } from '@nestjs/swagger';

import { CurrentUser } from '@common/auth/current-user.decorator';
import type { IAuthenticatedUser } from '@app/types';
import { RequirePermission } from '@common/auth/require-permission.decorator';
import { RequiresRecentAuthentication } from '@common/auth/recent-authentication.guard';
import { CursorPage, ListQueryDto } from '@common/http-contract/cursor-page';

import {
    CreateApiKeyDto,
    UpdateApiKeyDto,
    ApiKeyResponse,
    ApiKeyWithRawKeyResponse,
    RevokeApiKeyQueryDto,
    ApiKeyListQueryDto
} from '@domains/api-key';

import { ApiKeyService } from './api-key.service';

@ApiTags('API Keys')
@Controller({ path: 'api-keys', version: '1' })
@ApiBearerAuth()
export class ApiKeyController {
    constructor(private readonly apiKeyService: ApiKeyService) {}

    @ApiBody({ type: CreateApiKeyDto })
    @ApiCreatedResponse({
        description: 'API key created successfully',
        type: ApiKeyWithRawKeyResponse
    })
    @RequirePermission('api_keys:manage')
    @HttpCode(HttpStatus.CREATED)
    @RequiresRecentAuthentication()
    @Post()
    async create(@Body() dto: CreateApiKeyDto, @CurrentUser() user: IAuthenticatedUser): Promise<ApiKeyWithRawKeyResponse> {
        return this.apiKeyService.create(user.userId, dto);
    }

    @ApiOkResponse({ description: 'A page of API keys, newest first, revoked ones included unless `status` narrows it', type: CursorPage })
    @RequirePermission('api_keys:manage')
    @HttpCode(HttpStatus.OK)
    @Get()
    async findAll(@Query() query: ApiKeyListQueryDto): Promise<CursorPage<ApiKeyResponse>> {
        return this.apiKeyService.findAll(query);
    }

    @ApiOkResponse({
        description: 'API key details',
        type: ApiKeyResponse
    })
    @RequirePermission('api_keys:manage')
    @HttpCode(HttpStatus.OK)
    @Get(':id')
    async findOne(@Param('id') id: string): Promise<ApiKeyResponse> {
        return this.apiKeyService.findById(id);
    }

    @ApiBody({ type: UpdateApiKeyDto })
    @ApiOkResponse({
        description: 'API key updated successfully',
        type: ApiKeyResponse
    })
    @RequirePermission('api_keys:manage')
    @HttpCode(HttpStatus.OK)
    @RequiresRecentAuthentication()
    @Patch(':id')
    async update(@Param('id') id: string, @Body() dto: UpdateApiKeyDto, @CurrentUser() user: IAuthenticatedUser): Promise<ApiKeyResponse> {
        return this.apiKeyService.update(id, user.userId, dto);
    }

    /** v5.7 API §3.1 names PATCH; PUT stays until the dashboard build that still sends it is replaced. */
    @ApiOperation({ summary: 'Deprecated: use PATCH /v1/api-keys/{id}', deprecated: true })
    @Header('Deprecation', 'true')
    @RequirePermission('api_keys:manage')
    @RequiresRecentAuthentication()
    @Put(':id')
    async replace(@Param('id') id: string, @Body() dto: UpdateApiKeyDto, @CurrentUser() user: IAuthenticatedUser): Promise<ApiKeyResponse> {
        return this.apiKeyService.update(id, user.userId, dto);
    }

    @ApiOkResponse({
        description: 'API key rotated; a new secret is returned exactly once',
        type: ApiKeyWithRawKeyResponse
    })
    @RequirePermission('api_keys:manage')
    @HttpCode(HttpStatus.OK)
    @RequiresRecentAuthentication()
    @Post(':id/rotate')
    async rotate(@Param('id') id: string, @CurrentUser() user: IAuthenticatedUser): Promise<ApiKeyWithRawKeyResponse> {
        return this.apiKeyService.rotate(id, user.userId);
    }

    @ApiOkResponse({ description: 'API key revoked successfully' })
    @RequirePermission('api_keys:manage')
    @HttpCode(HttpStatus.NO_CONTENT)
    @RequiresRecentAuthentication()
    @Delete(':id')
    async delete(@Param('id') id: string, @Query() query: RevokeApiKeyQueryDto, @CurrentUser() user: IAuthenticatedUser): Promise<void> {
        await this.apiKeyService.delete(id, user.userId, query.reason);
    }
}
