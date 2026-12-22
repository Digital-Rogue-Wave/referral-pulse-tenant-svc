import { Body, Controller, Get, HttpCode, HttpStatus, Param, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiCreatedResponse, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';

import type { IAuthenticatedUser } from '@app/types';
import { CurrentUser } from '@common/auth/current-user.decorator';
import { RequirePermission } from '@common/auth/require-permission.decorator';
import { CursorPage, ListQueryDto } from '@common/http-contract/cursor-page';
import { CreateDataSubjectRequestDto, DataSubjectRequestResponse } from '@domains/compliance';

import { DataSubjectRequestService } from './data-subject-request.service';

/** v5.7 API §3.15: `tenant:settings` on every route (Owner), which is always checked live in Keto. */
@ApiTags('Compliance')
@ApiBearerAuth()
@Controller({ path: 'data-subject-requests', version: '1' })
export class DataSubjectRequestController {
    constructor(private readonly requests: DataSubjectRequestService) {}

    @ApiOperation({
        summary: 'Submit a data-subject request (access · erasure · portability)',
        description: 'Executed in every service within one month. A person the platform does not know is accepted like any other.'
    })
    @ApiCreatedResponse({ type: DataSubjectRequestResponse })
    @RequirePermission('tenant:settings')
    @HttpCode(HttpStatus.CREATED)
    @Post()
    async submit(@Body() dto: CreateDataSubjectRequestDto, @CurrentUser() user: IAuthenticatedUser): Promise<DataSubjectRequestResponse> {
        return this.requests.create(dto, user.userId);
    }

    @ApiOperation({ summary: 'List the data-subject requests, newest first' })
    @ApiOkResponse({ type: CursorPage })
    @RequirePermission('tenant:settings')
    @HttpCode(HttpStatus.OK)
    @Get()
    async list(@Query() query: ListQueryDto): Promise<CursorPage<DataSubjectRequestResponse>> {
        return this.requests.list(query);
    }

    @ApiOperation({ summary: 'Status, receipts and export link of a data-subject request' })
    @ApiOkResponse({ type: DataSubjectRequestResponse })
    @RequirePermission('tenant:settings')
    @HttpCode(HttpStatus.OK)
    @Get(':id')
    async findOne(@Param('id') id: string): Promise<DataSubjectRequestResponse> {
        return this.requests.findOne(id);
    }
}
