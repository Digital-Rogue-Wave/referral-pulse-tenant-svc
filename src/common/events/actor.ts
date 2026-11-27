/** The actor of this service's own automated actions (jobs, SLA checks, expiries). */
export const SERVICE_ACTOR = 'service:tenant-svc';

/**
 * v5.2 actor form, shared by `audit_log.actor` and the `actor` property of published events: `user:{id}` ·
 * `service:{name}` · `super_admin:{id}`. A platform principal acts as `staff:{identity}` (E1 D17) and is recorded as a
 * Super Admin; a KYB provider's decision as the service it came from; nobody (`system`) as this service.
 */
export function toAuditActor(raw: string | null | undefined): string {
    if (!raw || raw === 'system') {
        return SERVICE_ACTOR;
    }
    if (raw.startsWith('staff:')) {
        return `super_admin:${raw.slice('staff:'.length)}`;
    }
    if (raw.startsWith('provider:')) {
        return `service:${raw.slice('provider:'.length)}`;
    }
    return /^(user|service|super_admin):/.test(raw) ? raw : `user:${raw}`;
}
