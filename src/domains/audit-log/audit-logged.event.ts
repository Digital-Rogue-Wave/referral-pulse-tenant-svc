import type { Prisma } from '@prisma-gen/generated/client';

import { BaseDomainEvent } from '@domains/common/events';

/** Event Model v5.2 §5.12 `audit.logged`: one per audited action, as stored in `audit_log` (redacted). */
export interface AuditLoggedPayload {
    audit_id: string;
    actor: string;
    action: string;
    object_type: string;
    object_id: string;
    reason: string | null;
    before: Prisma.JsonObject | null;
    after: Prisma.JsonObject | null;
    ip_hash: string | null;
    request_id: string | null;
    logged_at: string;
}

export const AUDIT_LOGGED = 'audit.logged' as const;

/** The in-process event the outbox turns into `audit.logged`, for one `audit_log` row. */
export class AuditLoggedEvent extends BaseDomainEvent {
    readonly eventType = AUDIT_LOGGED;
    readonly aggregateId: string;
    readonly tenantId: string;
    readonly payload: AuditLoggedPayload;
    /** The operator, for the envelope's `actor` (a service or Super Admin actor is the system there). */
    readonly userId?: string;

    constructor(row: Prisma.AuditLogCreateManyInput) {
        super();
        this.aggregateId = row.id!;
        this.tenantId = row.tenantId;
        this.userId = row.actor.startsWith('user:') ? row.actor.slice('user:'.length) : undefined;
        this.payload = {
            audit_id: row.id!,
            actor: row.actor,
            action: row.action,
            object_type: row.targetType ?? '',
            object_id: row.targetId ?? '',
            reason: row.reason ?? null,
            before: jsonObject(row.before),
            after: jsonObject(row.after),
            ip_hash: row.ipHash ?? null,
            request_id: row.requestId ?? null,
            logged_at: new Date(row.occurredAt ?? Date.now()).toISOString()
        };
    }
}

function jsonObject(value: unknown): Prisma.JsonObject | null {
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Prisma.JsonObject) : null;
}
