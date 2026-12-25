import { Injectable, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { AllConfigType } from '@app/config/config.type';
import { OnEvent } from '@nestjs/event-emitter';
import type { Prisma } from '@prisma-gen/generated/client';

import { AppLoggerService } from '@common/logging/app-logger.service';
import { MetricsService } from '@common/monitoring/metrics.service';
import { TenantContextService } from '@common/tenant-aware/tenant-context.service';
import { TransactionEventEmitterService } from '@common/events/transaction-event-emitter.service';
import { hashIp } from '@common/helper/keyed-hash';
import { DatabaseService } from '@app/database/database.service';
import { EventOutboxWriter } from '@common/events/outbox/event-outbox.writer';
import { AUDIT_LOGGED, AuditLoggedEvent } from '@domains/audit-log';
import type { BaseDomainEvent } from '@domains/common/events';

import { auditActor, toAuditEntry } from './audited-actions';
import { isAnnounced, redactSecrets } from './audit-logged';

/** Marks an in-process event whose audit row was already written inside its transaction. */
const AUDIT_WRITTEN = Symbol('auditWritten');

export type AuditClient = Pick<Prisma.TransactionClient, 'auditLog' | 'eventOutbox'>;
type Flaggable = BaseDomainEvent & { [AUDIT_WRITTEN]?: true };

/**
 * Records operator actions in `audit_log` from the domain events services already emit.
 *
 * - Inside a transaction: written just before commit with the transaction client, so an action is audited
 *   if and only if it happened.
 * - Outside a transaction: written when the event is emitted. Only actions with nothing else to write in the
 *   database are left there (an upgrade request answered by Stripe); a failed write is logged and counted in
 *   `audit_log_write_failures_total` (US1.9.1 F8).
 *
 * The row id is the domain event id, so a trail row can be matched to the outbox row of the same fact. `before` and
 * `after` are redacted of credentials, and a row written after a live Keto check is announced as `audit.logged`
 * (Event Model v5.2 §5.12) in the same transaction.
 */
@Injectable()
export class AuditLogWriter implements OnModuleInit {
    constructor(
        private readonly prisma: DatabaseService,
        private readonly txEventEmitter: TransactionEventEmitterService,
        private readonly context: TenantContextService,
        private readonly logger: AppLoggerService,
        private readonly metrics: MetricsService,
        private readonly outbox: EventOutboxWriter,
        private readonly config: ConfigService<AllConfigType>
    ) {
        this.logger.setContext(AuditLogWriter.name);
    }

    onModuleInit(): void {
        this.txEventEmitter.registerBeforeCommitHook(async (tx, events) => {
            const domainEvents = events.map(({ payload }) => payload).filter(isDomainEvent);
            await this.write(tx, domainEvents);
            domainEvents.forEach((event) => (event[AUDIT_WRITTEN] = true));
        });
    }

    @OnEvent('**', { async: true })
    async onEmitted(payload: unknown): Promise<void> {
        if (!isDomainEvent(payload) || payload[AUDIT_WRITTEN]) {
            return;
        }
        payload[AUDIT_WRITTEN] = true;
        try {
            await this.write(this.prisma, [payload]);
        } catch (error) {
            this.metrics.createCounter('audit_log_write_failures_total').add(1, { event: payload.eventType });
            this.logger.error('Could not record an operator action in the audit log', error instanceof Error ? error.stack : undefined, {
                eventType: payload.eventType,
                eventId: payload.eventId,
                tenantId: payload.tenantId
            });
        }
    }

    async write(client: AuditClient, events: BaseDomainEvent[]): Promise<void> {
        await this.record(
            client,
            events.flatMap((event) => this.toRow(event) ?? [])
        );
    }

    /**
     * Stores audit rows written outside the domain events too (Super Admin access, Super Admin decisions): redacted, and
     * announced as `audit.logged` when §5.12 asks for it. Pass the transaction client to keep both in the change's commit.
     */
    async record(client: AuditClient, rows: Prisma.AuditLogCreateManyInput[]): Promise<void> {
        if (rows.length === 0) {
            return;
        }
        const redacted = rows.map((row) => ({ ...row, before: redactSecrets(row.before), after: redactSecrets(row.after) }));
        await client.auditLog.createMany({ data: redacted, skipDuplicates: true });
        const liveChecked = this.context.getMetadata<boolean>('liveChecked') === true;
        const announced = redacted.filter((row) => isAnnounced(row.action, liveChecked));
        if (announced.length > 0) {
            await this.outbox.write(
                client,
                announced.map((row) => ({ event: AUDIT_LOGGED, payload: new AuditLoggedEvent(row) }))
            );
        }
    }

    private toRow(event: BaseDomainEvent): Prisma.AuditLogCreateManyInput | null {
        const actor = auditActor(event);
        const entry = actor ? toAuditEntry(event) : null;
        if (!actor || !entry || !event.tenantId) {
            return null;
        }
        return {
            id: event.eventId,
            tenantId: event.tenantId,
            actor,
            action: entry.action,
            targetType: entry.targetType,
            targetId: entry.targetId,
            reason: entry.reason,
            requestId: this.context.getRequestId() ?? null,
            ipHash: hashIp(this.context.getIp(), event.tenantId, this.config.getOrThrow('ipHash.key', { infer: true })),
            before: entry.before ?? undefined,
            after: entry.after ?? undefined,
            occurredAt: event.occurredAt ?? new Date()
        };
    }
}

function isDomainEvent(value: unknown): value is Flaggable {
    return typeof value === 'object' && value !== null && typeof (value as BaseDomainEvent).eventType === 'string';
}
