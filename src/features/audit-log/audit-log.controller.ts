import { Controller, Get, HttpCode, HttpStatus, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';

import { DashboardOnly, RequirePermission } from '@common/auth/require-permission.decorator';
import { CursorPage } from '@common/http-contract/cursor-page';
import { AuditLogQueryDto, AuditLogResponse } from '@domains/audit-log';

import { AuditLogService } from './audit-log.service';

/**
 * The operator-action trail, read in the dashboard only (Failure Model v5.2 §5.3; DB Model §3 `audit_log`
 * "dashboard-only"): no API key or service token reaches it, and the public API Contract lists no audit route.
 */
@ApiTags('Audit log')
@DashboardOnly()
@ApiBearerAuth()
@Controller({ path: 'audit-log', version: '1' })
export class AuditLogController {
    constructor(private readonly auditLog: AuditLogService) {}

    @ApiOperation({ summary: 'List operator actions, newest first' })
    @ApiOkResponse({ type: CursorPage })
    @RequirePermission('tenant:read')
    @HttpCode(HttpStatus.OK)
    @Get()
    async list(@Query() query: AuditLogQueryDto): Promise<CursorPage<AuditLogResponse>> {
        return this.auditLog.list(query);
    }
}
