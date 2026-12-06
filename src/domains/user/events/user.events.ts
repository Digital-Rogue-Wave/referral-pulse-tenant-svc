import { BaseDomainEvent } from '@domains/common/events';

/**
 * Domain event emitted when a platform user is registered into a tenant
 * (Identity & Access — referralai_event_model_v2.1.md §4.12: user.registered).
 */
export class UserRegisteredEvent extends BaseDomainEvent {
    readonly eventType = 'user.registered' as const;

    constructor(
        public readonly aggregateId: string,
        public readonly tenantId: string,
        public readonly role: string,
        public readonly userId?: string
    ) {
        super();
    }
}

/**
 * Domain event emitted when a platform user's role changes
 * (Identity & Access — referralai_event_model_v2.1.md §4.12: user.role_changed).
 */
export class UserRoleChangedEvent extends BaseDomainEvent {
    readonly eventType = 'user.role_changed' as const;

    constructor(
        public readonly aggregateId: string,
        public readonly tenantId: string,
        public readonly oldRole: string,
        public readonly newRole: string,
        public readonly userId?: string
    ) {
        super();
    }
}

/**
 * Domain event emitted when a platform user authenticates
 * (Identity & Access — referralai_event_model_v2.1.md §4.12: user.logged_in). Login itself happens at
 * Ory; this is emitted from the Ory after-login webhook. Wire payload: { user_id, auth_method }.
 */
export class UserLoggedInEvent extends BaseDomainEvent {
    readonly eventType = 'user.logged_in' as const;

    constructor(
        public readonly aggregateId: string,
        public readonly tenantId: string,
        public readonly authMethod: string,
        public readonly role: string,
        public readonly userId?: string
    ) {
        super();
    }
}

/**
 * A member is disabled (E1 decision D5): kept in the tenant, but the Keto membership is revoked, cached
 * exchanges are dropped and Ory sessions are ended until an enable. Not published: the v5.1 Event Model's
 * identity list has no such event, so it stays in-process (Keto sync, cache, audit trail).
 */
export class UserDisabledEvent extends BaseDomainEvent {
    readonly eventType = 'user.disabled' as const;

    constructor(
        public readonly aggregateId: string,
        public readonly tenantId: string,
        public readonly role: string,
        public readonly userId?: string
    ) {
        super();
    }
}

/** A disabled member is enabled again: the Keto membership for their stored role is restored. In-process only. */
export class UserEnabledEvent extends BaseDomainEvent {
    readonly eventType = 'user.enabled' as const;

    constructor(
        public readonly aggregateId: string,
        public readonly tenantId: string,
        public readonly role: string,
        public readonly userId?: string
    ) {
        super();
    }
}

/**
 * Emitted when an operator is removed from a tenant. Downstream caches keyed on the user must drop it;
 * the membership is revoked in Keto and the user's Ory sessions are ended.
 */
export class UserRemovedEvent extends BaseDomainEvent {
    readonly eventType = 'user.removed' as const;

    constructor(
        public readonly aggregateId: string,
        public readonly tenantId: string,
        public readonly role: string,
        public readonly userId?: string
    ) {
        super();
    }
}

/**
 * Emitted when an operator is invited to a tenant (Product Spec, per-domain events: `user.invited`).
 * Carries the invitation id and role only — never the invitee's address or the token.
 */
export class UserInvitedEvent extends BaseDomainEvent {
    readonly eventType = 'user.invited' as const;

    constructor(
        public readonly aggregateId: string,
        public readonly tenantId: string,
        public readonly role: string,
        public readonly userId?: string
    ) {
        super();
    }
}

/**
 * Emitted when an operator's personal data is erased for a data-subject request (Product Spec "DSR
 * Propagation": Identity anonymises the user record). The record keeps its id; `dsrId` ties the receipt to
 * the request. Services holding the operator's contact details drop them on this event.
 */
export class UserAnonymisedEvent extends BaseDomainEvent {
    readonly eventType = 'user.anonymised' as const;

    constructor(
        public readonly aggregateId: string,
        public readonly tenantId: string,
        public readonly dsrId: string
    ) {
        super();
    }
}

/**
 * v5.3 API §2 `POST /v1/signup` for an address that already has an account: the answer stays the same 202 and the
 * member gets a sign-in reminder instead of a verification mail. Not in the v5.3 Event Model — tenant-service's
 * extension (decided 2026-12-06), for notification-svc, which resolves the address through the internal contact route.
 */
export class UserSigninReminderRequestedEvent extends BaseDomainEvent {
    readonly eventType = 'user.signin_reminder_requested' as const;

    constructor(
        public readonly aggregateId: string,
        public readonly tenantId: string,
        public readonly requestedAt: Date
    ) {
        super();
    }
}

/**
 * Event type constants for convenience
 */
export const UserEvents = {
    REGISTERED: 'user.registered',
    ROLE_CHANGED: 'user.role_changed',
    LOGGED_IN: 'user.logged_in',
    REMOVED: 'user.removed',
    INVITED: 'user.invited',
    ANONYMISED: 'user.anonymised',
    SIGNIN_REMINDER_REQUESTED: 'user.signin_reminder_requested'
} as const;
