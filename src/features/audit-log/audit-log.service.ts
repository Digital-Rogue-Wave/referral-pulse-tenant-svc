import { Injectable } from '@nestjs/common';
import { ulid } from 'ulid';

import type { IAuthenticatedUser } from '@app/types';
import { toAuditActor } from '@common/events/actor';
import { CursorPage, cursorPage } from '@common/http-contract/cursor-page';
import { TenantAwareService } from '@common/tenant-aware/tenant-aware.service';
import { DatabaseService } from '@app/database/database.service';
import { AuditLogProps, AuditLogQueryDto, AuditLogResponse, toAuditLogResponse } from '@domains/audit-log';

import { AuditLogWriter } from './audit-log.writer';

/** Read side of the operator-action trail. Rows are written by `AuditLogWriter`, never through this service. */
@Injectable()
export class AuditLogService {
    constructor(
        private readonly prisma: DatabaseService,
        private readonly tenantAware: TenantAwareService,
        private readonly writer: AuditLogWriter
    ) {}

    /** v5.3 API §3.17: the read is itself an audit entry (`audit_log.read`, with the filters), recorded before the page. */
    async list(query: AuditLogQueryDto, reader: IAuthenticatedUser): Promise<CursorPage<AuditLogResponse>> {
        const occurredAt = {
            ...(query.from ? { gte: new Date(query.from) } : {}),
            ...(query.to ? { lt: new Date(query.to) } : {})
        };
        const filters = {
            ...(query.action ? { action: query.action } : {}),
            ...(query.targetType ? { targetType: query.targetType } : {}),
            ...(query.targetId ? { targetId: query.targetId } : {}),
            ...(query.actor ? { actor: query.actor } : {}),
            ...(Object.keys(occurredAt).length > 0 ? { occurredAt } : {})
        };
        await this.recordRead(reader, query);
        return cursorPage(this.prisma.auditLog, this.tenantAware.withTenantFilter(filters), query, (row) => toAuditLogResponse(row as AuditLogProps));
    }

    private async recordRead(reader: IAuthenticatedUser, query: AuditLogQueryDto): Promise<void> {
        const filters = {
            actor: query.actor,
            action: query.action,
            target_type: query.targetType,
            target_id: query.targetId,
            from: query.from,
            to: query.to
        };
        await this.writer.record(this.prisma, [
            {
                id: ulid(),
                tenantId: reader.tenantId,
                actor: toAuditActor(reader.userId || (reader.identityId ? `staff:${reader.identityId}` : null)),
                action: 'audit_log.read',
                targetType: 'tenant',
                targetId: reader.tenantId,
                after: Object.fromEntries(Object.entries(filters).filter(([, value]) => value !== undefined)),
                occurredAt: new Date()
            }
        ]);
    }
}
