import type { Prisma } from '@prisma-gen/generated/client';

import type { BaseDomainEvent } from '@domains/common/events';
import { toAuditActor } from '@common/events/actor';
import { toSnakeCase } from '@common/http-contract/wire-case';
import type { ApiKeyCreatedEvent, ApiKeyDeletedEvent, ApiKeyRotatedEvent } from '@domains/api-key';
import type { ConsentRecordedEvent, DataSubjectCompletedEvent, DataSubjectReceiptEvent, DataSubjectRequestedEvent } from '@domains/compliance';
import type { AuditLoggedEvent } from '@domains/audit-log';
import type {
    ConnectionCreatedEvent,
    ConnectionRevokedEvent,
    ConnectionRotatedEvent,
    ConnectionSyncFailedEvent,
    ConnectionVerifiedEvent
} from '@domains/connection';
import type {
    SubscriptionCancelledEvent,
    SubscriptionChangedEvent,
    SubscriptionCreatedEvent,
    PaymentActionRequiredEvent,
    PaymentDisputedEvent,
    PaymentRefundedEvent,
    TenantPaymentStatusChangedEvent,
    TrialExpiredEvent,
    TrialReminderEvent
} from '@domains/billing';
import type {
    PlatformAccessGrantedEvent,
    TenantCreatedEvent,
    TenantClosedEvent,
    TenantClosingEvent,
    TenantDeletedEvent,
    TenantDeletionScheduledEvent,
    TenantDomainVerifiedEvent,
    TenantLockedEvent,
    TenantOwnershipTransferredEvent,
    TenantPlanStateChangedEvent,
    TenantSuspendedEvent,
    TenantUnlockedEvent,
    TenantSettingsUpdatedEvent,
    TenantUpdatedEvent,
    TenantWidgetSecretRotatedEvent
} from '@domains/tenant/events/tenant.events';
import type {
    UserAnonymisedEvent,
    UserDisabledEvent,
    UserInvitedEvent,
    UserLoggedInEvent,
    UserRegisteredEvent,
    UserRemovedEvent,
    UserRoleChangedEvent,
    UserSigninReminderRequestedEvent
} from '@domains/user';

/** Event Model §2.3 `object.object_type`, extended with tenant-service's aggregates (additive enum values). */
export type PublishedObjectType =
    | 'tenant'
    | 'user'
    | 'api_key'
    | 'subscription'
    | 'invitation'
    | 'connection'
    | 'consent'
    | 'data_subject_request'
    | 'audit_log';

/**
 * Flat properties (Event Model §2.5): primitives or flat arrays of primitives, snake_case keys. The one exception is
 * `audit.logged`, whose §5.12 `before` / `after` are the changed fields as objects.
 */
export type FlatProperties = Record<string, string | number | boolean | null | string[] | Prisma.InputJsonObject>;

/** What a domain event becomes on the bus; the envelope builder adds everything else. */
export interface PublishedEventDraft {
    eventType: string;
    /** Deterministic per domain fact (Event Model §2.1) — a replay of the same fact produces the same key. */
    externalId: string;
    object: { type: PublishedObjectType; id: string };
    properties: FlatProperties;
    schemaVersion?: number;
}

type Mapper<E> = (event: E) => PublishedEventDraft[];

const iso = (value: Date | string | undefined | null): string | null => (value ? new Date(value).toISOString() : null);
const tenantObject = (event: BaseDomainEvent) => ({ type: 'tenant' as const, id: event.tenantId });

/**
 * The public events tenant-service publishes, keyed by the in-process event name. Anything not listed here
 * stays in-process. Public names use snake_case actions; identity events follow Event Model v2.1 §4.12
 * (`user.registered`, `user.logged_in`, `api_key.created`, `api_key.revoked`) and the rest are this
 * service's documented extensions (NOTE.md "Events").
 */
const MAPPERS: Record<string, Mapper<never>> = {
    // ── Tenant lifecycle ──
    'tenant.created': (e: TenantCreatedEvent) => [
        {
            eventType: 'tenant.created',
            externalId: `tenant.created:${e.tenantId}`,
            object: tenantObject(e),
            properties: {
                tenant_id: e.tenantId,
                name: e.name,
                slug: e.slug,
                trial_started_at: iso(e.trialStartedAt),
                trial_ends_at: iso(e.trialEndsAt),
                data_region: e.residency?.dataRegion ?? null,
                retention_months: e.residency?.retentionMonths ?? null,
                plan: e.account?.plan ?? null,
                billing_country: e.account?.billingCountry ?? null,
                // v5.3 Event Model §5.11 adds these three.
                signup_source: e.signup?.source ?? null,
                website_url: e.signup?.websiteUrl ?? null,
                owner_user_id: e.ownerUserId
            }
        }
    ],
    'tenant.updated': (e: TenantUpdatedEvent) => [
        {
            eventType: 'tenant.updated',
            externalId: `tenant.updated:${e.eventId}`,
            object: tenantObject(e),
            properties: {
                tenant_id: e.tenantId,
                changed_fields: Object.keys(e.changes).sort().join(','),
                // Services applying the tenant's retention window need the new value, not only the field name.
                ...(e.changes.retentionMonths ? { retention_months: Number(e.changes.retentionMonths.to) } : {})
            }
        }
    ],
    'tenant.settings_updated': (e: TenantSettingsUpdatedEvent) => [
        {
            eventType: 'tenant.settings_updated',
            externalId: `tenant.settings_updated:${e.eventId}`,
            object: tenantObject(e),
            properties: {
                tenant_id: e.tenantId,
                changed_fields: Object.keys(e.changes).map(toSnakeCase).sort(),
                billing_country: e.snapshot.billingCountry,
                retention_months: e.snapshot.retentionMonths,
                // v5.3 Event Model: the snapshot adds website_url, brand (logo_url, primary_color, font) and payout_schedule.
                // Properties are flat (§2.5), so the brand travels as three brand_* fields.
                website_url: e.snapshot.websiteUrl,
                // v5.5 US1.7.9: Event Ingestion serves it at the claim, so it travels like the other settings it reads.
                privacy_notice_url: e.snapshot.privacyNoticeUrl,
                brand_logo_url: e.snapshot.brand?.logoUrl ?? null,
                brand_primary_color: e.snapshot.brand?.primaryColor ?? null,
                brand_font: e.snapshot.brand?.font ?? null,
                payout_schedule: e.snapshot.payoutSchedule,
                actor: toAuditActor(e.userId)
            }
        }
    ],
    'tenant.plan_state_changed': (e: TenantPlanStateChangedEvent) => [
        {
            eventType: 'tenant.plan_state_changed',
            externalId: `tenant.plan_state_changed:${e.eventId}`,
            object: tenantObject(e),
            properties: {
                tenant_id: e.tenantId,
                plan: e.plan,
                plan_state: e.planState,
                previous_state: e.previousState,
                reason: e.reason,
                // Properties are flat (Event Model §2.5), so the cap travels as cap_referral_arr and cap_currency.
                cap_referral_arr: e.cap.referralArr,
                cap_currency: e.cap.currency,
                referral_arr_12m: e.referralArr12m,
                changed_at: iso(e.changedAt)
            }
        }
    ],
    'tenant.suspended': (e: TenantSuspendedEvent) => [
        {
            eventType: 'tenant.suspended',
            externalId: `tenant.suspended:${e.tenantId}:${e.suspendedAt.toISOString()}`,
            object: tenantObject(e),
            properties: { tenant_id: e.tenantId, reason: e.reason, suspended_at: iso(e.suspendedAt) }
        }
    ],
    'tenant.unsuspended': (e: BaseDomainEvent) => [
        {
            eventType: 'tenant.unsuspended',
            externalId: `tenant.unsuspended:${e.eventId}`,
            object: tenantObject(e),
            properties: { tenant_id: e.tenantId }
        }
    ],
    'tenant.locked': (e: TenantLockedEvent) => [
        {
            eventType: 'tenant.locked',
            externalId: `tenant.locked:${e.tenantId}:${e.lockedAt.toISOString()}`,
            object: tenantObject(e),
            properties: { tenant_id: e.tenantId, locked_at: iso(e.lockedAt), lock_until: iso(e.lockUntil) }
        }
    ],
    'tenant.unlocked': (e: TenantUnlockedEvent) => [
        {
            eventType: 'tenant.unlocked',
            externalId: `tenant.unlocked:${e.tenantId}:${e.unlockedAt.toISOString()}`,
            object: tenantObject(e),
            properties: { tenant_id: e.tenantId, unlocked_at: iso(e.unlockedAt) }
        }
    ],
    'tenant.deletion-scheduled': (e: TenantDeletionScheduledEvent) => [
        {
            eventType: 'tenant.deletion_scheduled',
            externalId: `tenant.deletion_scheduled:${e.eventId}`,
            object: tenantObject(e),
            properties: { tenant_id: e.tenantId, scheduled_at: iso(e.scheduledAt), execution_date: iso(e.executionDate) }
        }
    ],
    'tenant.deletion-cancelled': (e: BaseDomainEvent) => [
        {
            eventType: 'tenant.deletion_cancelled',
            externalId: `tenant.deletion_cancelled:${e.eventId}`,
            object: tenantObject(e),
            properties: { tenant_id: e.tenantId }
        }
    ],
    'tenant.closing': (e: TenantClosingEvent) => [
        {
            eventType: 'tenant.closing',
            externalId: `tenant.closing:${e.eventId}`,
            object: tenantObject(e),
            properties: { tenant_id: e.tenantId, requested_by: e.requestedBy, export_window_ends_at: iso(e.exportWindowEndsAt), closed_at: null }
        }
    ],
    'tenant.closed': (e: TenantClosedEvent) => [
        {
            eventType: 'tenant.closed',
            externalId: `tenant.closed:${e.tenantId}`,
            object: tenantObject(e),
            properties: {
                tenant_id: e.tenantId,
                requested_by: e.requestedBy,
                export_window_ends_at: iso(e.exportWindowEndsAt),
                closed_at: iso(e.closedAt)
            }
        }
    ],
    'tenant.deleted': (e: TenantDeletedEvent) => [
        { eventType: 'tenant.deleted', externalId: `tenant.deleted:${e.tenantId}`, object: tenantObject(e), properties: { tenant_id: e.tenantId } }
    ],
    'tenant.ownership-transferred': (e: TenantOwnershipTransferredEvent) => [
        {
            eventType: 'tenant.ownership_transferred',
            externalId: `tenant.ownership_transferred:${e.eventId}`,
            object: tenantObject(e),
            properties: { tenant_id: e.tenantId, previous_owner_id: e.oldOwnerId, new_owner_id: e.newOwnerId, transferred_at: iso(e.transferredAt) }
        }
    ],
    'tenant.domain-verified': (e: TenantDomainVerifiedEvent) => [
        {
            eventType: 'tenant.domain_verified',
            externalId: `tenant.domain_verified:${e.tenantId}:${e.domain}`,
            object: tenantObject(e),
            properties: { tenant_id: e.tenantId, domain: e.domain, verified_at: iso(e.verifiedAt) }
        }
    ],
    'platform.access_granted': (e: PlatformAccessGrantedEvent) => [
        {
            eventType: 'platform.access_granted',
            externalId: `platform.access_granted:${e.eventId}`,
            object: tenantObject(e),
            properties: { super_admin_id: e.superAdminId, tenant_id: e.tenantId, expires_at: iso(e.expiresAt), granted_at: iso(e.grantedAt) }
        }
    ],
    // US1.5.4 F3: Event Ingestion drops its cached secret on this. No secret travels, only the grace end.
    'tenant.widget_secret_rotated': (e: TenantWidgetSecretRotatedEvent) => [
        {
            eventType: 'tenant.widget_secret_rotated',
            externalId: `tenant.widget_secret_rotated:${e.eventId}`,
            object: tenantObject(e),
            properties: { tenant_id: e.tenantId, kid: e.kid, previous_valid_until: iso(e.previousValidUntil) }
        }
    ],

    // ── Operators (v5.2 Event Model §5.11: user_id, tenant_id, role, previous_role, actor — never credentials) ──
    'user.registered': (e: UserRegisteredEvent) => [
        {
            eventType: 'user.registered',
            externalId: `user.registered:${e.aggregateId}`,
            object: { type: 'user', id: e.aggregateId },
            properties: {
                user_id: e.aggregateId,
                tenant_id: e.tenantId,
                role: e.role.toLowerCase(),
                previous_role: null,
                actor: toAuditActor(e.userId)
            }
        }
    ],
    'user.role_changed': (e: UserRoleChangedEvent) => [
        {
            eventType: 'user.role_changed',
            externalId: `user.role_changed:${e.eventId}`,
            object: { type: 'user', id: e.aggregateId },
            properties: {
                user_id: e.aggregateId,
                tenant_id: e.tenantId,
                role: e.newRole.toLowerCase(),
                previous_role: e.oldRole.toLowerCase(),
                actor: toAuditActor(e.userId)
            }
        }
    ],
    /** v5.3 Event Model: `user.disabled` replaces removal (`DELETE /v1/users/{id}` disables, the row kept). */
    'user.disabled': (e: UserDisabledEvent) => [
        {
            eventType: 'user.disabled',
            externalId: `user.disabled:${e.eventId}`,
            object: { type: 'user', id: e.aggregateId },
            properties: {
                user_id: e.aggregateId,
                tenant_id: e.tenantId,
                role: e.role.toLowerCase(),
                previous_role: null,
                actor: toAuditActor(e.userId)
            }
        }
    ],
    'user.removed': (e: UserRemovedEvent) => [
        {
            eventType: 'user.removed',
            externalId: `user.removed:${e.eventId}`,
            object: { type: 'user', id: e.aggregateId },
            properties: {
                user_id: e.aggregateId,
                tenant_id: e.tenantId,
                role: e.role.toLowerCase(),
                previous_role: null,
                actor: toAuditActor(e.userId)
            }
        }
    ],
    'user.anonymised': (e: UserAnonymisedEvent) => [
        {
            eventType: 'user.anonymised',
            externalId: `user.anonymised:${e.aggregateId}`,
            object: { type: 'user', id: e.aggregateId },
            properties: { user_id: e.aggregateId, tenant_id: e.tenantId, dsr_id: e.dsrId }
        }
    ],
    'user.invited': (e: UserInvitedEvent) => [
        {
            eventType: 'user.invited',
            externalId: `user.invited:${e.aggregateId}`,
            object: { type: 'invitation', id: e.aggregateId },
            properties: { invitation_id: e.aggregateId, tenant_id: e.tenantId, role: e.role.toLowerCase() }
        }
    ],
    'user.signin_reminder_requested': (e: UserSigninReminderRequestedEvent) => [
        {
            eventType: 'user.signin_reminder_requested',
            externalId: `user.signin_reminder_requested:${e.aggregateId}:${e.requestedAt.toISOString()}`,
            object: { type: 'user', id: e.aggregateId },
            properties: { user_id: e.aggregateId, tenant_id: e.tenantId, requested_at: e.requestedAt.toISOString() }
        }
    ],
    'user.logged_in': (e: UserLoggedInEvent) => [
        {
            eventType: 'user.logged_in',
            externalId: `user.logged_in:${e.eventId}`,
            object: { type: 'user', id: e.aggregateId },
            properties: {
                user_id: e.aggregateId,
                tenant_id: e.tenantId,
                role: e.role.toLowerCase(),
                previous_role: null,
                actor: toAuditActor(e.userId),
                auth_method: e.authMethod
            }
        }
    ],

    // ── API keys (v5.2 Event Model §5.11: key_id, key_type, key_prefix, actor — never the key or its hash) ──
    'api-key.created': (e: ApiKeyCreatedEvent) => [
        {
            eventType: 'api_key.created',
            externalId: `api_key.created:${e.payload.apiKeyId}`,
            object: { type: 'api_key', id: e.payload.apiKeyId },
            properties: {
                key_id: e.payload.apiKeyId,
                key_type: e.payload.keyType,
                key_prefix: e.payload.keyPrefix,
                actor: toAuditActor(e.payload.createdBy)
            }
        }
    ],
    'api-key.deleted': (e: ApiKeyDeletedEvent) => [
        {
            eventType: 'api_key.revoked',
            externalId: `api_key.revoked:${e.payload.apiKeyId}`,
            object: { type: 'api_key', id: e.payload.apiKeyId },
            properties: {
                key_id: e.payload.apiKeyId,
                key_type: e.payload.keyType,
                key_prefix: e.payload.keyPrefix,
                actor: toAuditActor(e.payload.deletedBy)
            }
        }
    ],
    'api-key.rotated': (e: ApiKeyRotatedEvent) => [
        {
            eventType: 'api_key.rotated',
            externalId: `api_key.rotated:${e.payload.apiKeyId}:${e.payload.newKeyPrefix}`,
            object: { type: 'api_key', id: e.payload.apiKeyId },
            properties: { key_id: e.payload.apiKeyId, key_type: e.payload.keyType, tenant_id: e.tenantId, rotated_by: e.payload.rotatedBy }
        }
    ],

    // ── Connections (v5.2 Event Model §5.11: connection.created · verified · rotated · revoked · sync_failed) ──
    // Event Ingestion drops its cached signing secret on each, and reward-service keeps its payout-Connection replica
    // (gate 2) from them. Credentials never travel on the bus.
    'connection.created': (e: ConnectionCreatedEvent) => [
        connectionDraft('connection.created', e.payload.connectionId, e, { created_by: e.payload.createdBy })
    ],
    'connection.verified': (e: ConnectionVerifiedEvent) => [
        connectionDraft('connection.verified', e.payload.connectionId, e, { verified_at: iso(e.payload.verifiedAt), source: e.payload.source })
    ],
    // A connection rotates many times, so its key is the event's own id.
    'connection.rotated': (e: ConnectionRotatedEvent) => [
        connectionDraft('connection.rotated', e.eventId, e, {
            rotated_at: iso(e.payload.rotatedAt),
            old_secret_valid_until: iso(e.payload.oldSecretValidUntil),
            rotated_by: e.payload.rotatedBy
        })
    ],
    'connection.revoked': (e: ConnectionRevokedEvent) => [
        connectionDraft('connection.revoked', e.payload.connectionId, e, { revoked_by: e.payload.revokedBy })
    ],
    // v5.2 §5.11 `failure (for sync_failed: job_id, reason)`, flat as §2.5 requires; one event per failed job.
    'connection.sync_failed': (e: ConnectionSyncFailedEvent) => [
        connectionDraft('connection.sync_failed', `${e.payload.connectionId}:${e.payload.jobId}`, e, {
            job_id: e.payload.jobId,
            reason: e.payload.reason
        })
    ],

    // ── Billing (this service's extension) ──
    'subscription.created': (e: SubscriptionCreatedEvent) => [subscriptionDraft('subscription.created', e)],
    'subscription.changed': (e: SubscriptionChangedEvent) => [subscriptionDraft('subscription.changed', e)],
    'subscription.cancelled': (e: SubscriptionCancelledEvent) => [
        {
            eventType: 'subscription.cancelled',
            externalId: `subscription.cancelled:${e.stripeSubscriptionId ?? e.eventId}`,
            object: { type: 'subscription', id: e.stripeSubscriptionId ?? e.tenantId },
            properties: { tenant_id: e.tenantId, cancelled_at: iso(e.cancelledAt), ends_at: iso(e.cancellationEffectiveAt), reason: e.reason ?? null }
        }
    ],
    'trial.reminder': (e: TrialReminderEvent) => [
        {
            eventType: 'trial.reminder',
            externalId: `trial.reminder:${e.tenantId}:${e.daysRemaining}`,
            object: tenantObject(e),
            properties: { tenant_id: e.tenantId, trial_ends_at: iso(e.trialEndsAt), days_remaining: e.daysRemaining }
        }
    ],
    'trial.expired': (e: TrialExpiredEvent) => [
        {
            eventType: 'trial.expired',
            externalId: `trial.expired:${e.tenantId}`,
            object: tenantObject(e),
            properties: { tenant_id: e.tenantId, trial_ends_at: iso(e.trialEndsAt) }
        }
    ],
    'tenant.payment-status-changed': (e: TenantPaymentStatusChangedEvent) => paymentStatusDrafts(e),
    'payment.action_required': (e: PaymentActionRequiredEvent) => [
        {
            eventType: 'payment.action_required',
            externalId: `payment.action_required:${e.stripeEventId}`,
            object: tenantObject(e),
            properties: {
                tenant_id: e.tenantId,
                invoice_id: e.stripeInvoiceId,
                hosted_invoice_url: e.hostedInvoiceUrl,
                amount_due: e.amountDue,
                currency: e.currency
            }
        }
    ],
    'payment.disputed': (e: PaymentDisputedEvent) => [
        {
            eventType: e.phase === 'opened' ? 'payment.dispute_opened' : 'payment.dispute_closed',
            externalId: `payment.dispute_${e.phase}:${e.stripeEventId}`,
            object: tenantObject(e),
            properties: {
                tenant_id: e.tenantId,
                dispute_id: e.disputeId,
                charge_id: e.chargeId,
                amount: e.amount,
                currency: e.currency,
                reason: e.reason,
                status: e.disputeStatus
            }
        }
    ],
    'payment.refunded': (e: PaymentRefundedEvent) => [
        {
            eventType: 'payment.refunded',
            externalId: `payment.refunded:${e.stripeEventId}`,
            object: tenantObject(e),
            properties: {
                tenant_id: e.tenantId,
                charge_id: e.chargeId,
                amount_refunded: e.amountRefunded,
                currency: e.currency,
                fully_refunded: e.fullyRefunded
            }
        }
    ],

    // ── Compliance (Product Spec R-CPL-01's "Event Model compliance family") ──
    // The four names are R-CPL-01's and R-CPL-02's; the payloads are not, because the Event Model
    // defines none of them. Derived from what R-CPL-02 says each has to carry, and sent back as a spec
    // patch — see NOTE.md §V5.16.
    'consent.recorded': (e: ConsentRecordedEvent) => [
        {
            eventType: 'consent.recorded',
            externalId: `consent.recorded:${e.aggregateId}`,
            object: { type: 'consent', id: e.aggregateId },
            properties: {
                tenant_id: e.tenantId,
                subject_email_hash: e.payload.subjectEmailHash,
                subject_external_id: e.payload.subjectExternalId,
                tracking_consent: e.payload.trackingConsent,
                marketing_consent: e.payload.marketingConsent,
                consent_source: e.payload.consentSource,
                consent_recorded_at: iso(e.payload.recordedAt)
            }
        }
    ],
    'data_subject_request.requested': (e: DataSubjectRequestedEvent) => [
        {
            eventType: 'data_subject_request.requested',
            externalId: `data_subject_request.requested:${e.aggregateId}`,
            object: { type: 'data_subject_request', id: e.aggregateId },
            properties: {
                tenant_id: e.tenantId,
                request_id: e.aggregateId,
                type: e.payload.type,
                // §5.11 names one `subject_keys` property and §2.5 keeps properties flat: the object travels as JSON.
                subject_keys: JSON.stringify(e.payload.subjectKeys),
                requested_at: iso(e.payload.requestedAt),
                deadline: iso(e.payload.deadline),
                submitted_by: e.payload.submittedBy
            }
        }
    ],
    'erasure.receipt': (e: DataSubjectReceiptEvent) => [receiptDraft(e)],
    'access.receipt': (e: DataSubjectReceiptEvent) => [receiptDraft(e)],
    'portability.receipt': (e: DataSubjectReceiptEvent) => [receiptDraft(e)],
    'erasure.completed': (e: DataSubjectCompletedEvent) => [completedDraft(e)],
    'access.completed': (e: DataSubjectCompletedEvent) => [completedDraft(e)],
    'portability.completed': (e: DataSubjectCompletedEvent) => [completedDraft(e)],
    // Event Model v5.2 §5.12: one per audited action, the `audit_log` row as stored (before/after redacted).
    'audit.logged': (e: AuditLoggedEvent) => [
        {
            eventType: 'audit.logged',
            externalId: `audit.logged:${e.payload.audit_id}`,
            object: { type: 'audit_log', id: e.payload.audit_id },
            properties: { tenant_id: e.tenantId, ...e.payload }
        }
    ]
};

/** v5.7 Event Model §5.11 `{erasure,access,portability}.receipt`. */
function receiptDraft(e: DataSubjectReceiptEvent): PublishedEventDraft {
    return {
        eventType: e.eventType,
        externalId: `${e.eventType}:${e.aggregateId}:${e.receipt.service}:${e.receipt.store}`,
        object: { type: 'data_subject_request', id: e.aggregateId },
        properties: { tenant_id: e.tenantId, request_id: e.aggregateId, ...e.receipt }
    };
}

/** v5.7 Event Model §5.11 `{erasure,access,portability}.completed`; the receipts travel as JSON (§2.5: flat properties). */
function completedDraft(e: DataSubjectCompletedEvent): PublishedEventDraft {
    return {
        eventType: e.eventType,
        externalId: `${e.eventType}:${e.aggregateId}`,
        object: { type: 'data_subject_request', id: e.aggregateId },
        properties: {
            tenant_id: e.tenantId,
            request_id: e.aggregateId,
            receipts: JSON.stringify(e.payload.receipts),
            completed_at: iso(e.payload.completedAt),
            export_url: e.payload.exportUrl
        }
    };
}

type ConnectionEvent = ConnectionCreatedEvent | ConnectionVerifiedEvent | ConnectionRotatedEvent | ConnectionRevokedEvent | ConnectionSyncFailedEvent;

/** Every connection event carries the same facts (v5.2 Event Model §5.11): id, provider, direction, status. */
function connectionDraft(eventType: string, key: string, e: ConnectionEvent, extra: FlatProperties): PublishedEventDraft {
    return {
        eventType,
        externalId: `${eventType}:${key}`,
        object: { type: 'connection', id: e.payload.connectionId },
        properties: {
            connection_id: e.payload.connectionId,
            tenant_id: e.tenantId,
            provider: e.payload.provider,
            direction: e.payload.direction,
            status: e.payload.status,
            ...extra
        }
    };
}

function subscriptionDraft(eventType: string, e: SubscriptionCreatedEvent | SubscriptionChangedEvent): PublishedEventDraft {
    return {
        eventType,
        externalId: `${eventType}:${e.stripeEventId ?? e.eventId}`,
        object: { type: 'subscription', id: e.stripeSubscriptionId ?? e.tenantId },
        properties: {
            tenant_id: e.tenantId,
            plan: e.billingPlan,
            status: e.subscriptionStatus,
            current_period_start: iso(e.currentPeriodStart),
            current_period_end: iso(e.currentPeriodEnd)
        }
    };
}

/**
 * One payment-status change becomes the generic `tenant.payment_status_changed` plus the specific signal
 * consumers act on. Access tiers for non-payment are named `tenant.payment_*` so they can never be confused
 * with a tenant's self-lock (`tenant.locked`).
 */
function paymentStatusDrafts(e: TenantPaymentStatusChangedEvent): PublishedEventDraft[] {
    const properties: FlatProperties = {
        tenant_id: e.tenantId,
        previous_status: e.previousStatus,
        new_status: e.nextStatus,
        changed_at: iso(e.changedAt),
        reason: e.reason ?? null
    };
    const draft = (eventType: string): PublishedEventDraft => ({
        eventType,
        externalId: `${eventType}:${e.eventId}`,
        object: tenantObject(e),
        properties
    });
    const specific: Record<string, string[]> = {
        past_due: ['payment.failed'],
        restricted: ['tenant.payment_restricted'],
        locked: ['tenant.payment_locked'],
        active: e.previousStatus === 'active' ? [] : ['payment.restored', 'tenant.payment_restored']
    };
    return [draft('tenant.payment_status_changed'), ...(specific[e.nextStatus] ?? []).map(draft)];
}

/** Public drafts for an in-process event, or an empty list when it stays in-process. */
export function toPublishedEvents(eventName: string, event: unknown): PublishedEventDraft[] {
    const mapper = MAPPERS[eventName] as Mapper<unknown> | undefined;
    return mapper ? mapper(event) : [];
}

export const isPublishedEvent = (eventName: string): boolean => eventName in MAPPERS;

/** Every in-process event type that is published on `tenant-events`. */
export const PUBLISHED_EVENT_TYPES: readonly string[] = Object.keys(MAPPERS);
