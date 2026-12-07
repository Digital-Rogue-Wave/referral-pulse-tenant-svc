/**
 * Tenant lifecycle status (DB Model §3 `tenants.status`). `locked` is this service's additive value for the
 * self-service lock; `closed` is terminal (the tenant was deleted and its PII purged).
 * Payment access tiers live in `payment_status`, not here.
 */
export enum TenantStatus {
    ACTIVE = 'active',
    SUSPENDED = 'suspended',
    LOCKED = 'locked',
    /** v5.3 R-ACT-12: the 30-day read-and-export window of an account being closed. */
    CLOSING = 'closing',
    CLOSED = 'closed'
}

/** v5.3 Product Spec R-ACT-12: the read-and-export window a closing account keeps before its data is deleted. */
export const CLOSURE_EXPORT_WINDOW_DAYS = 30;

/** v5.3 DB Model §3 `tenants.plan_state` (Product Spec R-ACT-09/10). */
export enum PlanState {
    OK = 'ok',
    TRIAL_LOCKED = 'trial_locked',
    CAP_REACHED = 'cap_reached'
}

/** v5.3 Event Model `tenant.plan_state_changed.reason`: what moved the plan or its state. */
export enum PlanStateChangeReason {
    TRIAL_EXPIRED = 'trial_expired',
    CARD_ON_FILE = 'card_on_file',
    CAP_REACHED = 'cap_reached',
    CAP_CLEARED = 'cap_cleared',
    PLAN_CHANGED = 'plan_changed'
}

/** v5.3 DB Model §3 `tenants.signup_source`: `POST /v1/signup` or `POST /platform/v1/tenants`. */
export enum SignupSource {
    SELF_SERVICE = 'self_service',
    PLATFORM = 'platform'
}
