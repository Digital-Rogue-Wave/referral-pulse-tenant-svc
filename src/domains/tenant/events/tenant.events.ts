import { BaseDomainEvent } from '@domains/common/events';
import type { PlanState, PlanStateChangeReason, SignupSource } from '../tenant.types';

// ============================================================
// Tenant Domain Events
// ============================================================

export class TenantCreatedEvent extends BaseDomainEvent {
    readonly eventType = 'tenant.created' as const;

    constructor(
        public readonly aggregateId: string,
        public readonly tenantId: string,
        public readonly name: string,
        public readonly slug: string,
        /** The Owner's `users.id`; on a platform create that is the invited Owner, who keeps the id on accepting. */
        public readonly ownerUserId: string,
        public readonly trialStartedAt: Date,
        public readonly trialEndsAt: Date,
        public readonly userId?: string,
        /** Residency and raw-data retention (API §8.3) — services holding event data apply them. */
        public readonly residency?: { dataRegion: string; retentionMonths: number },
        /** v5.2 Event Model §5.11: the plan and billing country on the tenant row. */
        public readonly account?: { plan: string; billingCountry: string | null },
        /** v5.3 Event Model §5.11: how the tenant was created and the website given then. */
        public readonly signup?: { source: SignupSource; websiteUrl: string | null }
    ) {
        super();
    }
}

export class TenantUpdatedEvent extends BaseDomainEvent {
    readonly eventType = 'tenant.updated' as const;

    constructor(
        public readonly aggregateId: string,
        public readonly tenantId: string,
        public readonly changes: Record<string, { from: unknown; to: unknown }>,
        public readonly userId?: string
    ) {
        super();
    }
}

/**
 * v5.2 Event Model §5.11 `tenant.settings_updated`: the Owner changed settings through PATCH /v1/tenant/settings.
 * Carries the changed fields and a snapshot of the billing country and retention window, which retention jobs and
 * the services that word notices or apply tax rules read, plus (v5.3) the website URL, the widget brand Ingestion
 * serves and the payout schedule the batch worker reads. Legal address and VAT id are named, never published.
 */
export class TenantSettingsUpdatedEvent extends BaseDomainEvent {
    readonly eventType = 'tenant.settings_updated' as const;

    constructor(
        public readonly aggregateId: string,
        public readonly tenantId: string,
        public readonly changes: Record<string, { from: unknown; to: unknown }>,
        public readonly snapshot: {
            billingCountry: string | null;
            retentionMonths: number;
            websiteUrl: string | null;
            privacyNoticeUrl: string | null;
            brand: { logoUrl?: string; primaryColor?: string; font?: string } | null;
            payoutSchedule: string;
        },
        public readonly userId?: string
    ) {
        super();
    }
}

/**
 * v5.3 Event Model `tenant.plan_state_changed` (Product Spec R-ACT-09/10): the plan or its state moved — the trial
 * locked, a card lifted the lock, the referral ARR reached or left the cap, or the plan changed. Ingestion's edge copy,
 * referral-service, campaign-service and notifications act on it.
 */
export class TenantPlanStateChangedEvent extends BaseDomainEvent {
    readonly eventType = 'tenant.plan_state_changed' as const;

    constructor(
        public readonly aggregateId: string,
        public readonly tenantId: string,
        public readonly plan: string,
        public readonly planState: PlanState,
        public readonly previousState: PlanState,
        public readonly reason: PlanStateChangeReason,
        /** Minor units of `currency`; null on an uncapped plan. */
        public readonly cap: { referralArr: number | null; currency: string },
        public readonly referralArr12m: number | null,
        public readonly changedAt: Date
    ) {
        super();
    }
}

export class TenantDeletedEvent extends BaseDomainEvent {
    readonly eventType = 'tenant.deleted' as const;

    constructor(
        public readonly aggregateId: string,
        public readonly tenantId: string,
        public readonly name: string,
        public readonly slug: string,
        public readonly userId?: string
    ) {
        super();
    }
}

export class TenantSuspendedEvent extends BaseDomainEvent {
    readonly eventType = 'tenant.suspended' as const;

    constructor(
        public readonly aggregateId: string,
        public readonly tenantId: string,
        public readonly reason: string,
        public readonly suspendedAt: Date,
        public readonly userId?: string
    ) {
        super();
    }
}

export class TenantUnsuspendedEvent extends BaseDomainEvent {
    readonly eventType = 'tenant.unsuspended' as const;

    constructor(
        public readonly aggregateId: string,
        public readonly tenantId: string,
        public readonly unsuspendedAt: Date,
        public readonly userId?: string
    ) {
        super();
    }
}

export class TenantLockedEvent extends BaseDomainEvent {
    readonly eventType = 'tenant.locked' as const;

    constructor(
        public readonly aggregateId: string,
        public readonly tenantId: string,
        public readonly reason: string,
        public readonly lockedAt: Date,
        public readonly lockUntil?: Date,
        public readonly userId?: string
    ) {
        super();
    }
}

export class TenantUnlockedEvent extends BaseDomainEvent {
    readonly eventType = 'tenant.unlocked' as const;

    constructor(
        public readonly aggregateId: string,
        public readonly tenantId: string,
        public readonly unlockedBy: string,
        public readonly unlockedAt: Date,
        public readonly userId?: string
    ) {
        super();
    }
}

export class TenantDeletionScheduledEvent extends BaseDomainEvent {
    readonly eventType = 'tenant.deletion-scheduled' as const;

    constructor(
        public readonly aggregateId: string,
        public readonly tenantId: string,
        public readonly scheduledAt: Date,
        public readonly executionDate: Date,
        public readonly reason: string,
        public readonly userId?: string
    ) {
        super();
    }
}

export class TenantDeletionCancelledEvent extends BaseDomainEvent {
    readonly eventType = 'tenant.deletion-cancelled' as const;

    constructor(
        public readonly aggregateId: string,
        public readonly tenantId: string,
        public readonly cancelledAt: Date,
        public readonly userId?: string
    ) {
        super();
    }
}

export class TenantOwnershipTransferredEvent extends BaseDomainEvent {
    readonly eventType = 'tenant.ownership-transferred' as const;

    constructor(
        public readonly aggregateId: string,
        public readonly tenantId: string,
        public readonly oldOwnerId: string,
        public readonly newOwnerId: string,
        public readonly transferredAt: Date,
        public readonly userId?: string
    ) {
        super();
    }
}

export class TenantDomainVerifiedEvent extends BaseDomainEvent {
    readonly eventType = 'tenant.domain-verified' as const;

    constructor(
        public readonly aggregateId: string,
        public readonly tenantId: string,
        public readonly domain: string,
        public readonly verifiedAt: Date,
        public readonly userId?: string
    ) {
        super();
    }
}

// ============================================================
// Event type constants
// ============================================================

/** The Owner read the widget-token secret (US1.5.4 F2). In-process only: it exists for the audit trail. */
export class TenantWidgetSecretRevealedEvent extends BaseDomainEvent {
    readonly eventType = 'tenant.widget_secret_revealed' as const;

    constructor(
        public readonly aggregateId: string,
        public readonly tenantId: string,
        public readonly userId: string
    ) {
        super();
    }
}

/**
 * The widget-token secret was replaced (US1.5.4 F3). Published so Event Ingestion drops its cached copy at
 * once; it carries no secret, only until when the previous one is still accepted.
 */
export class TenantWidgetSecretRotatedEvent extends BaseDomainEvent {
    readonly eventType = 'tenant.widget_secret_rotated' as const;

    constructor(
        public readonly aggregateId: string,
        public readonly tenantId: string,
        public readonly kid: string,
        public readonly previousValidUntil: Date,
        public readonly userId: string
    ) {
        super();
    }
}

/**
 * v5.3 Event Model `tenant.closing` / `tenant.closed` (R-ACT-12): `{tenant_id, requested_by, export_window_ends_at,
 * closed_at}`. `requestedBy` is the actor form (`user:{id}` or `super_admin:{id}`); `closedAt` is null while closing.
 */
export class TenantClosingEvent extends BaseDomainEvent {
    readonly eventType = 'tenant.closing' as const;

    constructor(
        public readonly aggregateId: string,
        public readonly tenantId: string,
        public readonly requestedBy: string,
        public readonly exportWindowEndsAt: Date,
        public readonly userId?: string
    ) {
        super();
    }
}

export class TenantClosedEvent extends BaseDomainEvent {
    readonly eventType = 'tenant.closed' as const;

    constructor(
        public readonly aggregateId: string,
        public readonly tenantId: string,
        public readonly requestedBy: string,
        public readonly exportWindowEndsAt: Date | null,
        public readonly closedAt: Date
    ) {
        super();
    }
}

/** `POST /v1/tenant/close/cancel` during the export window. In-process only: v5.3 names no event, the trail records it. */
export class TenantClosureCancelledEvent extends BaseDomainEvent {
    readonly eventType = 'tenant.closure_cancelled' as const;

    constructor(
        public readonly aggregateId: string,
        public readonly tenantId: string,
        public readonly userId?: string
    ) {
        super();
    }
}

/**
 * In-process only (v5.5 US1.1.7): the Owner of a platform-created tenant gets their account-setup link by email. The
 * link sets a password, so this event is never published and the audit trail records only that it was sent.
 */
export class TenantOwnerSetupLinkIssuedEvent extends BaseDomainEvent {
    readonly eventType = 'tenant.owner_setup_link_issued' as const;

    constructor(
        public readonly aggregateId: string,
        public readonly tenantId: string,
        public readonly recipient: { email: string; setupLink: string; expiresAt: Date; companyName: string },
        public readonly userId?: string
    ) {
        super();
    }
}

/** v5.5 Event Model `platform.access_granted`: a platform access token was minted for this tenant. Audit-only. */
export class PlatformAccessGrantedEvent extends BaseDomainEvent {
    readonly eventType = 'platform.access_granted' as const;

    constructor(
        public readonly aggregateId: string,
        public readonly tenantId: string,
        public readonly superAdminId: string,
        public readonly expiresAt: Date,
        public readonly grantedAt: Date,
        public readonly userId: string
    ) {
        super();
    }
}

export const TenantEvents = {
    CLOSING: 'tenant.closing',
    CLOSED: 'tenant.closed',
    CLOSURE_CANCELLED: 'tenant.closure_cancelled',
    CREATED: 'tenant.created',
    UPDATED: 'tenant.updated',
    SETTINGS_UPDATED: 'tenant.settings_updated',
    PLAN_STATE_CHANGED: 'tenant.plan_state_changed',
    DELETED: 'tenant.deleted',
    SUSPENDED: 'tenant.suspended',
    UNSUSPENDED: 'tenant.unsuspended',
    LOCKED: 'tenant.locked',
    UNLOCKED: 'tenant.unlocked',
    DELETION_SCHEDULED: 'tenant.deletion-scheduled',
    DELETION_CANCELLED: 'tenant.deletion-cancelled',
    OWNERSHIP_TRANSFERRED: 'tenant.ownership-transferred',
    DOMAIN_VERIFIED: 'tenant.domain-verified',
    WIDGET_SECRET_REVEALED: 'tenant.widget_secret_revealed',
    WIDGET_SECRET_ROTATED: 'tenant.widget_secret_rotated',
    OWNER_SETUP_LINK_ISSUED: 'tenant.owner_setup_link_issued',
    PLATFORM_ACCESS_GRANTED: 'platform.access_granted'
} as const;
