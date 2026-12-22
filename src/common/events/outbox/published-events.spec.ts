import { ApiKeyCreatedEvent, ApiKeyDeletedEvent, ApiKeyRotatedEvent } from '@domains/api-key';
import {
    PaymentActionRequiredEvent,
    PaymentDisputedEvent,
    PaymentRefundedEvent,
    SubscriptionCancelledEvent,
    SubscriptionChangedEvent,
    SubscriptionCreatedEvent,
    TenantPaymentStatusChangedEvent,
    TrialExpiredEvent,
    TrialReminderEvent
} from '@domains/billing';
import { AuditLoggedEvent } from '@domains/audit-log';
import {
    ConsentRecordedEvent,
    DataSubjectCompletedEvent,
    DataSubjectReceiptEvent,
    DataSubjectRequestedEvent,
    DataSubjectRequestType
} from '@domains/compliance';
import type { BaseDomainEvent } from '@domains/common/events';
import {
    ConnectionCreatedEvent,
    ConnectionRevokedEvent,
    ConnectionRotatedEvent,
    ConnectionSyncFailedEvent,
    ConnectionVerifiedEvent
} from '@domains/connection';
import {
    TenantCreatedEvent,
    PlatformAccessGrantedEvent,
    TenantClosedEvent,
    TenantClosingEvent,
    TenantDeletedEvent,
    TenantDeletionCancelledEvent,
    TenantDeletionScheduledEvent,
    TenantDomainVerifiedEvent,
    TenantLockedEvent,
    TenantOwnershipTransferredEvent,
    TenantSuspendedEvent,
    TenantUnlockedEvent,
    TenantUnsuspendedEvent,
    TenantSettingsUpdatedEvent,
    TenantUpdatedEvent,
    TenantWidgetSecretRotatedEvent,
    TenantPlanStateChangedEvent
} from '@domains/tenant/events/tenant.events';
import { PlanState, PlanStateChangeReason, SignupSource } from '@domains/tenant/tenant.types';
import {
    UserAnonymisedEvent,
    UserDisabledEvent,
    UserInvitedEvent,
    UserLoggedInEvent,
    UserRegisteredEvent,
    UserRemovedEvent,
    UserRoleChangedEvent,
    UserSigninReminderRequestedEvent
} from '@domains/user';

import { isPublishedEvent, PUBLISHED_EVENT_TYPES, toPublishedEvents } from './published-events';

const T = 't1';
const NOW = new Date('2026-09-22T00:00:00Z');
const ISO = NOW.toISOString();
/** A subject is only ever named by hash on the bus, which the "never puts an email address" test pins. */
const HASH = 'a'.repeat(64);

/** One representative of every published in-process event. */
const RECEIPT = {
    service: 'reward',
    store: 'postgres',
    status: 'completed',
    technique: 'anonymise',
    records_affected: 3,
    completed_at: NOW.toISOString(),
    export_ref: null
};
const EVENTS: BaseDomainEvent[] = [
    new TenantCreatedEvent(T, T, 'Acme', 'acme', 'k1', NOW, NOW, 'u1', { dataRegion: 'eu-central-1', retentionMonths: 24 }),
    new TenantUpdatedEvent(T, T, { retentionMonths: { from: 24, to: 12 } }, 'u1'),
    new TenantPlanStateChangedEvent(
        T,
        T,
        'trial',
        PlanState.TRIAL_LOCKED,
        PlanState.OK,
        PlanStateChangeReason.TRIAL_EXPIRED,
        { referralArr: null, currency: 'EUR' },
        null,
        NOW
    ),
    new TenantSettingsUpdatedEvent(
        T,
        T,
        { retentionMonths: { from: 24, to: 12 }, vatId: { from: null, to: 'DE123456789' } },
        { billingCountry: 'DE', retentionMonths: 12, websiteUrl: null, privacyNoticeUrl: null, brand: null, payoutSchedule: 'daily' },
        'u1'
    ),
    new TenantSuspendedEvent(T, T, 'fraud', NOW),
    new TenantUnsuspendedEvent(T, T, NOW),
    new TenantLockedEvent(T, T, 'owner request', NOW, NOW, 'u1'),
    new TenantUnlockedEvent(T, T, 'u1', NOW, 'u1'),
    new TenantDeletionScheduledEvent(T, T, NOW, NOW, 'closing', 'u1'),
    new TenantDeletionCancelledEvent(T, T, NOW, 'u1'),
    new TenantDeletedEvent(T, T, 'Acme', 'acme'),
    new TenantClosingEvent(T, T, 'user:u1', new Date('2027-01-06T00:00:00.000Z'), 'u1'),
    new TenantClosedEvent(T, T, 'user:u1', new Date('2027-01-06T00:00:00.000Z'), new Date('2027-01-06T01:00:00.000Z')),
    new TenantOwnershipTransferredEvent(T, T, 'u1', 'u2', NOW, 'u1'),
    new TenantDomainVerifiedEvent(T, T, 'refer.acme.io', NOW),
    new PlatformAccessGrantedEvent(T, T, 'staff-1', new Date('2026-11-02T10:15:00Z'), NOW, 'staff:staff-1'),
    new TenantWidgetSecretRotatedEvent(T, T, 'kid-2', new Date('2026-11-09T11:00:00Z'), 'u1'),
    new UserRegisteredEvent('u1', T, 'owner'),
    new UserRoleChangedEvent('u2', T, 'viewer', 'admin', 'u1'),
    new UserRemovedEvent('u2', T, 'operator', 'u1'),
    new UserDisabledEvent('u3', T, 'viewer', 'u1'),
    new UserInvitedEvent('inv1', T, 'operator', 'u1'),
    new UserLoggedInEvent('u1', T, 'password', 'owner', 'u1'),
    new UserSigninReminderRequestedEvent('u1', T, NOW),
    new UserAnonymisedEvent('u2', T, 'dsr1'),
    new ApiKeyCreatedEvent(
        'k1',
        T,
        { apiKeyId: 'k1', tenantId: T, label: 'CI', keyPrefix: 'abcd', keyType: 'secret', createdBy: 'u1', createdAt: NOW },
        'u1'
    ),
    new ApiKeyDeletedEvent(
        'k1',
        T,
        { apiKeyId: 'k1', tenantId: T, keyLabel: 'CI', keyPrefix: 'abcd', keyType: 'secret', deletedBy: 'u1', deletedAt: NOW, reason: 'leak' },
        'u1'
    ),
    new ApiKeyRotatedEvent('k1', T, { apiKeyId: 'k1', keyType: 'secret', oldKeyPrefix: 'abcd', newKeyPrefix: 'efgh', rotatedBy: 'u1' }, 'u1'),
    new SubscriptionCreatedEvent('b1', T, 'Growth', 'active', 'sub1', 'cus1', NOW, NOW, 'evt1', 'u1'),
    new SubscriptionChangedEvent('b1', T, 'Starter', 'past_due', 'sub1', 'cus1', NOW, NOW, 'evt2'),
    new SubscriptionCancelledEvent('b1', T, ISO, ISO, 'sub1', 'Free', 'tenant_deleted'),
    new TrialReminderEvent(T, T, ISO, 3, ISO),
    new TrialExpiredEvent(T, T, ISO, ISO),
    new TenantPaymentStatusChangedEvent(T, T, 'active', 'past_due', ISO),
    new PaymentActionRequiredEvent('b1', T, 'evt3', 'in1', 'https://invoice.stripe.com/i/x', 4900, 'eur'),
    new PaymentDisputedEvent('b1', T, 'evt4', 'closed', 'dp1', 'ch1', 4900, 'eur', 'fraudulent', 'lost'),
    new PaymentRefundedEvent('b1', T, 'evt5', 'ch1', 4900, 'eur', true),
    new ConnectionCreatedEvent(
        'c1',
        T,
        { connectionId: 'c1', provider: 'stripe', direction: 'inbound', status: 'pending_verification', createdBy: 'u1' },
        'u1'
    ),
    new ConnectionVerifiedEvent(
        'c1',
        T,
        { connectionId: 'c1', provider: 'stripe', direction: 'inbound', status: 'active', verifiedAt: new Date(ISO), source: 'callback' },
        'service:ingestion-svc'
    ),
    new ConnectionRotatedEvent(
        'c1',
        T,
        {
            connectionId: 'c1',
            provider: 'stripe',
            direction: 'inbound',
            status: 'active',
            rotatedAt: new Date(ISO),
            oldSecretValidUntil: new Date(ISO),
            rotatedBy: 'u1'
        },
        'u1'
    ),
    new ConnectionRevokedEvent('c1', T, { connectionId: 'c1', provider: 'stripe', direction: 'inbound', status: 'revoked', revokedBy: 'u1' }, 'u1'),
    new ConnectionSyncFailedEvent(
        'c2',
        T,
        { connectionId: 'c2', provider: 'hubspot', direction: 'both', status: 'active', jobId: 'delivery-1', reason: 'HubSpot 503' },
        'service:notification-svc'
    ),
    new ConsentRecordedEvent('cs1', T, {
        subjectEmailHash: HASH,
        subjectExternalId: 'cust-9',
        trackingConsent: 'granted',
        marketingConsent: 'denied',
        consentSource: 'cmp_banner',
        recordedAt: NOW
    }),
    new DataSubjectRequestedEvent(
        'dsr1',
        T,
        { type: 'erasure', subjectKeys: { email_hashes: [HASH] }, requestedAt: NOW, deadline: NOW, submittedBy: 'u1' },
        'u1'
    ),
    ...Object.values(DataSubjectRequestType).flatMap((type) => [
        new DataSubjectReceiptEvent('dsr1', T, type, RECEIPT),
        new DataSubjectCompletedEvent('dsr1', T, type, { receipts: [RECEIPT], completedAt: NOW, exportUrl: null })
    ]),
    new AuditLoggedEvent({
        id: '01JAUDIT00000000000000000A',
        tenantId: T,
        actor: 'user:u1',
        action: 'user.role_changed',
        targetType: 'user',
        targetId: 'u2',
        reason: null,
        requestId: 'req_1',
        ipHash: null,
        before: { role: 'viewer' },
        after: { role: 'operator' },
        occurredAt: NOW
    })
];

describe('Published events — the wire contract of every tenant-service event', () => {
    it.each(EVENTS.map((event) => [event.eventType, event] as const))('%s maps to a valid Event Model draft', (type, event) => {
        expect(isPublishedEvent(type)).toBe(true);
        const drafts = toPublishedEvents(type, event);

        expect(drafts.length).toBeGreaterThan(0);
        for (const draft of drafts) {
            expect(draft.eventType).toMatch(/^[a-z_]+\.[a-z_]+$/);
            expect(draft.externalId.startsWith(`${draft.eventType}:`)).toBe(true);
            expect(draft.object.id).toBeTruthy();
            // The tenant always travels in the envelope; a property copy, when present, must agree.
            expect([undefined, T]).toContain(draft.properties.tenant_id);
            for (const [key, value] of Object.entries(draft.properties)) {
                expect(key).toMatch(/^[a-z][a-z0-9_]{0,63}$/);
                // v5.2 Event Model §2.5: JSON primitives or flat arrays of primitives, no nested objects — except
                // `audit.logged`'s `before` / `after`, which §5.12 defines as the changed fields.
                const primitive = (item: unknown) => item === null || ['string', 'number', 'boolean'].includes(typeof item);
                const auditChange = draft.eventType === 'audit.logged' && ['before', 'after'].includes(key);
                expect(auditChange || (Array.isArray(value) ? value.every(primitive) : primitive(value))).toBe(true);
            }
        }
    });

    it('publishes audit.logged in the Event Model v5.2 §5.12 shape (US1.9.1 AC3)', () => {
        const event = EVENTS.find((e) => e instanceof AuditLoggedEvent)!;

        const [draft] = toPublishedEvents(event.eventType, event);

        expect(draft).toEqual({
            eventType: 'audit.logged',
            externalId: 'audit.logged:01JAUDIT00000000000000000A',
            object: { type: 'audit_log', id: '01JAUDIT00000000000000000A' },
            properties: {
                tenant_id: T,
                audit_id: '01JAUDIT00000000000000000A',
                actor: 'user:u1',
                action: 'user.role_changed',
                object_type: 'user',
                object_id: 'u2',
                reason: null,
                before: { role: 'viewer' },
                after: { role: 'operator' },
                ip_hash: null,
                request_id: 'req_1',
                logged_at: NOW.toISOString()
            }
        });
    });

    it('publishes a data-subject request under its v5.1 name, with no dsr_ alias (US1.2.4 F5)', () => {
        const event = EVENTS.find((e) => e instanceof DataSubjectRequestedEvent)!;

        const [draft] = toPublishedEvents(event.eventType, event);

        expect(draft).toMatchObject({
            eventType: 'data_subject_request.requested',
            externalId: 'data_subject_request.requested:dsr1',
            properties: expect.objectContaining({ request_id: 'dsr1', type: 'erasure', subject_keys: JSON.stringify({ email_hashes: [HASH] }) })
        });
        expect(draft!.properties).not.toHaveProperty('dsr_id');
    });

    it('carries no invitation channel: v5.2 has no invitation setting (Appendix A #79)', () => {
        const event = EVENTS.find((e) => e.eventType === 'tenant.created')!;

        const [draft] = toPublishedEvents(event.eventType, event);

        expect(draft!.properties).toMatchObject({ tenant_id: T });
        expect(draft!.properties).not.toHaveProperty('invitation_channel');
    });

    it('gives tenant.created the v5.3 signup_source, website_url and owner_user_id (Event Model §5.11)', () => {
        const event = new TenantCreatedEvent(T, T, 'Acme', 'acme', 'u1', NOW, NOW, 'admin-1', undefined, undefined, {
            source: SignupSource.PLATFORM,
            websiteUrl: 'https://acme.com'
        });

        const [draft] = toPublishedEvents(event.eventType, event);

        expect(draft!.properties).toMatchObject({ signup_source: 'platform', website_url: 'https://acme.com', owner_user_id: 'u1' });
    });

    it('carries no verification threshold: v5.2 moved it to the Program (API §3.1)', () => {
        const event = EVENTS.find((e) => e.eventType === 'tenant.updated')!;

        const [draft] = toPublishedEvents(event.eventType, event);

        expect(draft!.properties).not.toHaveProperty('verification_required_above');
    });

    it('gives every user.* event user_id, tenant_id, role, previous_role and actor (v5.2 Event Model §5.11, US1.2.4)', () => {
        const props = (type: string) => toPublishedEvents(type, EVENTS.find((e) => e.eventType === type)!)[0]!.properties;

        expect(props('user.registered')).toEqual({ user_id: 'u1', tenant_id: T, role: 'owner', previous_role: null, actor: 'service:tenant-svc' });
        expect(props('user.role_changed')).toEqual({ user_id: 'u2', tenant_id: T, role: 'admin', previous_role: 'viewer', actor: 'user:u1' });
        expect(props('user.removed')).toEqual({ user_id: 'u2', tenant_id: T, role: 'operator', previous_role: null, actor: 'user:u1' });
        expect(props('tenant.closing')).toEqual({
            tenant_id: T,
            requested_by: 'user:u1',
            export_window_ends_at: '2027-01-06T00:00:00.000Z',
            closed_at: null
        });
        expect(props('tenant.closed')).toEqual({
            tenant_id: T,
            requested_by: 'user:u1',
            export_window_ends_at: '2027-01-06T00:00:00.000Z',
            closed_at: '2027-01-06T01:00:00.000Z'
        });
        expect(props('user.disabled')).toEqual({ user_id: 'u3', tenant_id: T, role: 'viewer', previous_role: null, actor: 'user:u1' });
        expect(props('user.logged_in')).toEqual({
            user_id: 'u1',
            tenant_id: T,
            role: 'owner',
            previous_role: null,
            actor: 'user:u1',
            auth_method: 'password'
        });
    });

    it('asks for a sign-in reminder with ids only — notification-svc reads the address from the contact route (v5.3 signup)', () => {
        const event = EVENTS.find((e) => e.eventType === 'user.signin_reminder_requested')!;

        const [draft] = toPublishedEvents(event.eventType, event);

        expect(draft).toEqual({
            eventType: 'user.signin_reminder_requested',
            externalId: `user.signin_reminder_requested:u1:${NOW.toISOString()}`,
            object: { type: 'user', id: 'u1' },
            properties: { user_id: 'u1', tenant_id: T, requested_at: NOW.toISOString() }
        });
    });

    it('announces a new key with its id, type, last four characters and actor only (v5.2 Event Model §5.11, US1.4.1)', () => {
        const event = EVENTS.find((e) => e.eventType === 'api-key.created')!;

        const [draft] = toPublishedEvents(event.eventType, event);

        expect(draft!.properties).toEqual({ key_id: 'k1', key_type: 'secret', key_prefix: 'abcd', actor: 'user:u1' });
    });

    it('announces a revocation with the key id, type, last four characters and actor only (v5.2 Event Model §5.11, US1.4.2)', () => {
        const event = EVENTS.find((e) => e.eventType === 'api-key.deleted')!;

        const [draft] = toPublishedEvents(event.eventType, event);

        expect(draft).toMatchObject({ eventType: 'api_key.revoked' });
        expect(draft!.properties).toEqual({ key_id: 'k1', key_type: 'secret', key_prefix: 'abcd', actor: 'user:u1' });
    });

    it('gives every connection event its direction and status, and the rotation its 24-hour end (v5.2 Event Model §5.11)', () => {
        const rotated = EVENTS.find((e) => e.eventType === 'connection.rotated')!;

        const [draft] = toPublishedEvents(rotated.eventType, rotated);

        expect(draft!.properties).toMatchObject({ connection_id: 'c1', direction: 'inbound', status: 'active', old_secret_valid_until: ISO });
        expect(draft!.externalId).toBe(`connection.rotated:${rotated.eventId}`);
        expect(JSON.stringify(draft)).not.toMatch(/secret"/);
    });

    it('publishes connection.sync_failed with the connection facts and the failure, flat, once per job (US1.5.2 AC3)', () => {
        const event = EVENTS.find((e) => e.eventType === 'connection.sync_failed')!;

        const [draft] = toPublishedEvents(event.eventType, event);

        expect(draft!.properties).toEqual({
            connection_id: 'c2',
            tenant_id: T,
            provider: 'hubspot',
            direction: 'both',
            status: 'active',
            job_id: 'delivery-1',
            reason: 'HubSpot 503'
        });
        expect(draft!.externalId).toBe('connection.sync_failed:c2:delivery-1');
    });

    it('publishes tenant.plan_state_changed with the v5.3 Event Model fields, the cap flattened (§2.5)', () => {
        const changedAt = new Date('2026-12-07T02:00:00Z');
        const [draft] = toPublishedEvents(
            'tenant.plan_state_changed',
            new TenantPlanStateChangedEvent(
                T,
                T,
                'grow',
                PlanState.CAP_REACHED,
                PlanState.OK,
                PlanStateChangeReason.CAP_REACHED,
                { referralArr: 5_000_000, currency: 'EUR' },
                5_100_000,
                changedAt
            )
        );
        expect(draft).toMatchObject({ eventType: 'tenant.plan_state_changed', object: { type: 'tenant', id: T } });
        expect(draft!.properties).toEqual({
            tenant_id: T,
            plan: 'grow',
            plan_state: 'cap_reached',
            previous_state: 'ok',
            reason: 'cap_reached',
            cap_referral_arr: 5_000_000,
            cap_currency: 'EUR',
            referral_arr_12m: 5_100_000,
            changed_at: changedAt.toISOString()
        });
    });

    it('publishes tenant.settings_updated with the changed fields and the snapshot, never the VAT id or address (v5.2 Event Model §5.11)', () => {
        const [draft] = toPublishedEvents(
            'tenant.settings_updated',
            new TenantSettingsUpdatedEvent(
                T,
                T,
                { retentionMonths: { from: 24, to: 12 }, vatId: { from: null, to: 'DE123456789' } },
                { billingCountry: 'DE', retentionMonths: 12, websiteUrl: null, privacyNoticeUrl: null, brand: null, payoutSchedule: 'daily' },
                'u1'
            )
        );
        expect(draft!.properties).toEqual({
            tenant_id: T,
            changed_fields: ['retention_months', 'vat_id'],
            billing_country: 'DE',
            retention_months: 12,
            website_url: null,
            privacy_notice_url: null,
            brand_logo_url: null,
            brand_primary_color: null,
            brand_font: null,
            payout_schedule: 'daily',
            actor: 'user:u1'
        });
    });

    it('flattens the v5.3 brand snapshot into brand_* fields (Event Model §2.5: flat properties)', () => {
        const [draft] = toPublishedEvents(
            'tenant.settings_updated',
            new TenantSettingsUpdatedEvent(
                T,
                T,
                { brand: { from: null, to: { primaryColor: '#1A73E8' } } },
                {
                    billingCountry: null,
                    retentionMonths: 24,
                    websiteUrl: 'https://acme.io',
                    privacyNoticeUrl: 'https://acme.io/privacy',
                    brand: { logoUrl: 'https://acme.io/logo.svg', primaryColor: '#1A73E8', font: 'Inter' },
                    payoutSchedule: 'weekly'
                },
                'u1'
            )
        );
        expect(draft!.properties).toMatchObject({
            changed_fields: ['brand'],
            billing_country: null,
            website_url: 'https://acme.io',
            privacy_notice_url: 'https://acme.io/privacy',
            brand_logo_url: 'https://acme.io/logo.svg',
            brand_primary_color: '#1A73E8',
            brand_font: 'Inter',
            payout_schedule: 'weekly'
        });
    });

    it('covers every mapper in the registry', () => {
        const covered = new Set<string>(EVENTS.map((event) => event.eventType));
        expect([...PUBLISHED_EVENT_TYPES].sort()).toEqual([...covered].sort());
    });

    it('never puts an email address or a raw token on the bus', () => {
        const wire = JSON.stringify(EVENTS.flatMap((event) => toPublishedEvents(event.eventType, event)));
        expect(wire).not.toMatch(/@[a-z0-9-]+\.[a-z]{2,}/i);
    });

    it('publishes nothing for in-process-only events', () => {
        expect(isPublishedEvent('tenant-setting.updated')).toBe(false);
        expect(toPublishedEvents('tenant-setting.updated', {})).toEqual([]);
    });
});
