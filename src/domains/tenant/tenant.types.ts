/**
 * Tenant lifecycle status (DB Model §3 `tenants.status`). `locked` is this service's additive value for the
 * self-service lock; `closed` is terminal (the tenant was deleted and its PII purged).
 * Payment access tiers live in `payment_status`, not here.
 */
export enum TenantStatus {
    ACTIVE = 'active',
    SUSPENDED = 'suspended',
    LOCKED = 'locked',
    CLOSED = 'closed'
}

/** v5.3 DB Model §3 `tenants.plan_state` (Product Spec R-ACT-09/10). */
export enum PlanState {
    OK = 'ok',
    TRIAL_LOCKED = 'trial_locked',
    CAP_REACHED = 'cap_reached'
}
