import { Module } from '@nestjs/common';

import { AuditLogController } from './audit-log.controller';
import { AuditLogService } from './audit-log.service';
import { AuditSinkConsumer } from './audit-sink.consumer';
import { AuditLogWriter } from './audit-log.writer';

/**
 * `audit_log` (DB Model §3): written from this service's domain events inside their transaction, and from the other
 * services' `audit.logged` records (the audit sink); read by the dashboard.
 */
@Module({
    controllers: [AuditLogController],
    providers: [AuditLogWriter, AuditLogService, AuditSinkConsumer],
    exports: [AuditLogWriter]
})
export class AuditLogModule {}
