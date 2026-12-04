import { Injectable } from '@nestjs/common';

import type { Message } from '@aws-sdk/client-sqs';
import { SqsConsumerEventHandler, SqsMessageHandler } from '@ssut/nestjs-sqs';

import { AUDIT_TRAIL_FIFO } from '@app/types';
import { DatabaseService } from '@app/database/database.service';
import { JsonService } from '@common/helper/json.service';
import { AppLoggerService } from '@common/logging/app-logger.service';
import { TenantContextService } from '@common/tenant-aware/tenant-context.service';

import { redactSecrets } from './audit-logged';

/** Event Model v5.2 §5.12 `audit.logged`, as the other services send it to the sink. */
export interface AuditLoggedRecord {
    audit_id: string;
    tenant_id: string;
    actor: string;
    action: string;
    object_type: string;
    object_id: string;
    reason?: string | null;
    before?: Record<string, unknown> | null;
    after?: Record<string, unknown> | null;
    ip_hash?: string | null;
    request_id?: string | null;
    logged_at: string;
}

const ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const ACTOR = /^(user|service|super_admin):.+/;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const isRecordObject = (value: unknown): boolean => value === undefined || value === null || (typeof value === 'object' && !Array.isArray(value));

/** The record, if it is a well-formed `audit.logged`; null otherwise. */
export function toAuditRecord(payload: unknown): AuditLoggedRecord | null {
    const r = payload as Partial<AuditLoggedRecord> | undefined;
    const valid =
        !!r &&
        typeof r.audit_id === 'string' &&
        ULID.test(r.audit_id) &&
        typeof r.tenant_id === 'string' &&
        r.tenant_id.length > 0 &&
        typeof r.actor === 'string' &&
        ACTOR.test(r.actor) &&
        typeof r.action === 'string' &&
        r.action.length > 0 &&
        typeof r.object_type === 'string' &&
        typeof r.object_id === 'string' &&
        typeof r.logged_at === 'string' &&
        !Number.isNaN(Date.parse(r.logged_at)) &&
        isRecordObject(r.before) &&
        isRecordObject(r.after) &&
        (r.ip_hash === undefined || r.ip_hash === null || SHA256_HEX.test(r.ip_hash));
    return valid ? (r as AuditLoggedRecord) : null;
}

/**
 * The platform audit sink's input (Product Spec R-CPL-01, US1.9.1 F1; US1.1.3 AC3): every other service sends one
 * `audit.logged` record per action to `audit-trail.fifo`, and this service keeps it in `audit_log`. Idempotent: the
 * row id is the record's `audit_id`, so a redelivery writes nothing twice.
 *
 * The services not yet moved to the explicit record still send every domain event (`audit.event`); those are
 * acknowledged and left out, which is what kept this queue unread before (NOTE.md B26-4).
 */
@Injectable()
export class AuditSinkConsumer {
    constructor(
        private readonly prisma: DatabaseService,
        private readonly tenantContext: TenantContextService,
        private readonly json: JsonService,
        private readonly logger: AppLoggerService
    ) {
        this.logger.setContext(AuditSinkConsumer.name);
    }

    @SqsMessageHandler(AUDIT_TRAIL_FIFO, false)
    async handle(message: Message): Promise<void> {
        const envelope = message.Body ? this.json.safeParse<{ eventType?: string; payload?: unknown }>(message.Body) : undefined;
        if (envelope?.eventType !== 'audit.logged') {
            this.logger.debug('Not an audit.logged record; left out of the audit log', { eventType: envelope?.eventType });
            return;
        }
        const record = toAuditRecord(envelope.payload);
        if (!record) {
            // A redelivery cannot make a malformed record valid, so it is acknowledged and reported.
            this.logger.warn('Malformed audit.logged record refused', { messageId: message.MessageId });
            return;
        }
        await this.store(record);
    }

    /** Errors propagate: SQS redelivers the message, and the `audit_id` key keeps the retry from writing twice. */
    async store(record: AuditLoggedRecord): Promise<void> {
        await this.tenantContext.runWithContext({ tenantId: record.tenant_id }, async () => {
            await this.prisma.auditLog.createMany({
                data: [
                    {
                        id: record.audit_id,
                        tenantId: record.tenant_id,
                        actor: record.actor,
                        action: record.action,
                        targetType: record.object_type,
                        targetId: record.object_id,
                        reason: record.reason ?? null,
                        requestId: record.request_id ?? null,
                        ipHash: record.ip_hash ?? null,
                        // The sender redacts (§5.12); the sink does it again, so no credential is kept whatever was sent.
                        before: (redactSecrets(record.before) ?? undefined) as never,
                        after: (redactSecrets(record.after) ?? undefined) as never,
                        occurredAt: new Date(record.logged_at)
                    }
                ],
                skipDuplicates: true
            });
        });
    }

    @SqsConsumerEventHandler(AUDIT_TRAIL_FIFO, 'error')
    onError(error: Error): void {
        this.logger.error(`SQS consumer error on ${AUDIT_TRAIL_FIFO}: ${error.message}`, error.stack);
    }

    @SqsConsumerEventHandler(AUDIT_TRAIL_FIFO, 'processing_error')
    onProcessingError(error: Error): void {
        this.logger.error(`Could not process a message from ${AUDIT_TRAIL_FIFO}: ${error.message}`, error.stack);
    }
}
