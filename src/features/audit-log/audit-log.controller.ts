import { Controller, Get, HttpCode, HttpStatus, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';

import type { IAuthenticatedUser } from '@app/types';
import { CurrentUser } from '@common/auth/current-user.decorator';
import { LiveCheck, RequirePermission } from '@common/auth/require-permission.decorator';
import { CursorPage } from '@common/http-contract/cursor-page';
import { AuditLogQueryDto, AuditLogResponse } from '@domains/audit-log';

import { AuditLogService } from './audit-log.service';

/**
 * v5.3 API §3.17 `GET /v1/audit-log` (Product Spec R-ACT-11): the Owner reads the tenant's trail through the API,
 * `tenant:read` checked live, and every read is itself an audit entry. API keys reach only the event and SDK routes,
 * and no service is granted this one.
 */
@ApiTags('Audit log')
@ApiBearerAuth()
@Controller({ path: 'audit-log', version: '1' })
export class AuditLogController {
    constructor(private readonly auditLog: AuditLogService) {}

    @ApiOperation({ summary: 'List operator actions, newest first' })
    @ApiOkResponse({ type: CursorPage })
    @RequirePermission('tenant:read')
    @LiveCheck()
    @HttpCode(HttpStatus.OK)
    @Get()
    async list(@Query() query: AuditLogQueryDto, @CurrentUser() user: IAuthenticatedUser): Promise<CursorPage<AuditLogResponse>> {
        return this.auditLog.list(query, user);
    }
}
