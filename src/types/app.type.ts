/**
 * Core application types and type utilities.
 * ALL types should be defined here.
 */

// ============================================================================
// AUTH CONSTANTS
// ============================================================================

export const IS_PUBLIC_KEY = 'isPublic';

/**
 * Marks a route as authenticated but tenant-optional: a valid (Ory-signed) human token is required,
 * but it need not carry a tenant claim. Used by the invitation accept flow, where a freshly-registered
 * invitee has an identity but no tenant membership yet. JwtAuthGuard enforces tenant presence on every
 * other human route.
 */
export const ALLOW_NO_TENANT_KEY = 'allowNoTenant';

// ============================================================================
// EVENT TYPES
// ============================================================================

/**
 * Event categories (entities/aggregates)
 * Add new categories as the application grows
 */
export type EventCategory =
    | 'toto'
    | 'user'
    | 'campaign'
    | 'reward'
    | 'referral'
    | 'analytics'
    | 'notification'
    | 'system'
    | 'email'
    | 'audit'
    | 'api-key'
    | 'api_key'
    | 'tenant'
    | 'billing'
    | 'invitation'
    | 'tenant-setting'
    | 'dns'
    | 'subscription'
    | 'trial'
    | 'usage'
    | 'payment'
    | 'connection'
    | 'platform'
    // Compliance (Product Spec R-CPL-01 names these four as the Event Model's compliance family)
    | 'consent'
    | 'data_subject_request' // v5.1 name; was 'dsr'
    | 'erasure'
    | 'access'
    | 'portability';

/**
 * Event actions (what happened)
 * Add new actions as needed
 */
export type EventAction =
    | 'created'
    | 'updated'
    | 'deleted'
    | 'activated'
    | 'deactivated'
    | 'completed'
    | 'failed'
    | 'sent'
    | 'received'
    | 'processed'
    | 'clicked'
    | 'converted'
    | 'rewarded'
    | 'expired'
    | 'paused'
    | 'uploaded'
    | 'event'
    | 'status'
    | 'accepted'
    | 'revoked'
    | 'rejected'
    | 'resent'
    | 'reserved'
    | 'released'
    | 'domain-added'
    | 'domain-verified'
    | 'domain-removed'
    | 'suspended'
    | 'unsuspended'
    | 'locked'
    | 'unlocked'
    | 'deletion-scheduled'
    | 'deletion-cancelled'
    | 'ownership-transferred'
    | 'invitation_sent'
    | 'changed'
    | 'cancelled'
    | 'downgrade-scheduled'
    | 'downgrade-cancelled'
    | 'upgraded'
    | 'reactivated'
    | 'payment-status-changed'
    | 'reminder'
    | 'restricted'
    | 'restored'
    | 'monthly_summary'
    | 'threshold_crossed'
    | 'registered'
    | 'role_changed'
    | 'logged_in'
    | 'removed'
    | 'disabled'
    | 'enabled'
    | 'rotated'
    | 'invited'
    | 'anonymised'
    | 'signin_reminder_requested'
    | 'action_required'
    | 'disputed'
    | 'refunded'
    | 'widget_secret_revealed'
    | 'widget_secret_rotated'
    | 'settings_updated'
    | 'plan_state_changed'
    | 'closing'
    | 'closed'
    | 'closure_cancelled'
    | 'verified'
    | 'credential_read'
    | 'receipt'
    | 'sync_failed'
    | 'owner_setup_link_issued'
    | 'access_granted'
    // Compliance
    | 'recorded'
    | 'requested'
    | 'logged';

/**
 * Valid base event type combining category and action
 * This is the strict format for domain events
 */
export type BaseEventType = `${EventCategory}.${EventAction}`;

// ============================================================================
// UTILITY TYPES
// ============================================================================

export type MaybeType<T> = T | undefined;
export type NullableType<T> = T | null;
export type OrNeverType<T> = T | never;

export type DeepPartial<T> = {
    [P in keyof T]?: T[P] extends object ? DeepPartial<T[P]> : T[P];
};

export type RequireKeys<T, K extends keyof T> = T & Required<Pick<T, K>>;
export type OptionalKeys<T, K extends keyof T> = Omit<T, K> & Partial<Pick<T, K>>;
export type Dictionary<T> = Record<string, T>;

// ============================================================================
// BRANDED TYPES (Nominal Typing)
// ============================================================================

export type Brand<K, T> = K & { __brand: T };

export type TenantId = Brand<string, 'TenantId'>;
export type UserId = Brand<string, 'UserId'>;
export type RequestId = Brand<string, 'RequestId'>;
export type CorrelationId = Brand<string, 'CorrelationId'>;
export type Ulid = Brand<string, 'Ulid'>;
export type ISOTimestamp = Brand<string, 'ISOTimestamp'>;
export type JwtToken = Brand<string, 'JwtToken'>;
export type IdempotencyKey = Brand<string, 'IdempotencyKey'>;

// ============================================================================
// ENUMS
// ============================================================================

export enum Environment {
    Development = 'development',
    Staging = 'staging',
    Production = 'production',
    Test = 'test'
}

/**
 * Idempotency scope for request deduplication
 */
export enum IdempotencyScope {
    /**
     * Global scope - same key across all tenants/users
     */
    Global = 'global',

    /**
     * Tenant scope - different key per tenant
     */
    Tenant = 'tenant',

    /**
     * User scope - different key per user
     */
    User = 'user',

    /**
     * Custom scope - uses custom key from request
     */
    Custom = 'custom'
}

/**
 * Job priority levels for BullMQ
 */
export enum JobPriority {
    Critical = 1,
    High = 3,
    Normal = 5,
    Low = 7,
    Lowest = 10
}

// ============================================================================
// ENUM-LIKE TYPES
// ============================================================================

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD' | 'OPTIONS';
export type MessageDeliveryStatus = 'pending' | 'sent' | 'delivered' | 'failed' | 'dlq';
export type JobStatus = 'waiting' | 'active' | 'completed' | 'failed' | 'delayed' | 'paused';
export type UploadStatus = 'pending' | 'uploading' | 'completed' | 'failed' | 'cancelled';
export type CircuitBreakerState = 'CLOSED' | 'OPEN' | 'HALF_OPEN';
export type HealthStatus = 'healthy' | 'unhealthy' | 'degraded';
export type IndicatorStatus = 'up' | 'down';
export type OutboxStatus = 'pending' | 'processing' | 'sent' | 'failed';
export type LogLevel = 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal';

// ============================================================================
// RESULT TYPES
// ============================================================================

export type Result<T, E = Error> = { success: true; data: T } | { success: false; error: E };

export type AsyncResult<T, E = Error> = Promise<Result<T, E>>;

// ============================================================================
// REQUEST CONTEXT TYPE (AsyncLocalStorage)
// ============================================================================

export type RequestContext = {
    requestId: string;
    tenantId: string;
    userId: string;
    correlationId?: string;
    idempotencyKey?: string;
    ip?: string;
    userAgent?: string;
    route?: string;
    method?: string;
    traceId?: string;
    spanId?: string;
    startTime?: number;
    metadata?: Record<string, unknown>;
    isInTransaction?: boolean;
    transactionEvents?: Array<{ event: string; payload: unknown }>;
};

export type RequiredContextKeys = 'requestId' | 'tenantId' | 'userId';
export type MinimalRequestContext = Pick<RequestContext, 'requestId' | 'tenantId'>;

// ============================================================================
// ERROR CODES
// ============================================================================

/**
 * Error codes per referralai_api_contract §error model — lowercase snake_case.
 * Standard platform codes followed by this service's tenant/billing-specific codes.
 */
export type ErrorCode =
    // 400 - Bad Request / Validation
    | 'invalid_request'
    | 'validation_failed'
    | 'invalid_parameter'
    | 'missing_required_field'
    | 'invalid_format'
    // 401 - Authentication
    | 'authentication_error'
    | 'invalid_api_key'
    | 'expired_token'
    | 'missing_authorization'
    | 'reauthentication_required'
    // 403 - Authorization
    | 'authorization_error'
    | 'insufficient_permissions'
    | 'tenant_access_denied'
    | 'resource_access_denied'
    // 404 - Not Found
    | 'not_found'
    | 'resource_not_found'
    | 'endpoint_not_found'
    // 409 - Conflict
    | 'conflict'
    | 'duplicate_resource'
    | 'state_conflict'
    | 'idempotency_key_collision'
    | 'idempotency_key_required'
    | 'idempotency_key_in_flight'
    | 'foreign_key_violation'
    | 'optimistic_lock_error'
    | 'connection_exists'
    | 'connection_not_authorised'
    | 'connection_source_busy'
    | 'user_already_member'
    | 'owner_email_in_use'
    | 'widget_secret_rotation_in_progress'
    // 422 - Unprocessable (API Contract §1: semantically invalid)
    | 'retention_out_of_range'
    | 'origins_not_applicable'
    | 'lawful_basis_required'
    | 'campaign_not_accepting_enrollments'
    // 429 - Rate Limit
    | 'rate_limit_exceeded'
    // 500 / 503
    | 'internal_error'
    | 'unexpected_error'
    | 'database_error'
    | 'service_unavailable'
    | 'circuit_breaker_open'
    // Tenant/billing-specific (this service)
    | 'tenant_not_found'
    | 'tenant_suspended'
    | 'tenant_locked'
    | 'tenant_closing'
    | 'tenant_context_required'
    | 'payment_required'
    | 'trial_expired'
    | 'last_owner'
    | 'plan_limit_exceeded'
    | 'file_not_found'
    | 'file_upload_failed'
    | 'invalid_file_url';

// ============================================================================
// EVENT TYPES - EVENTEMITTER2 (In-Process Events)
// ============================================================================

/**
 * EventEmitter2 event types for in-process side effects.
 * These events are handled by listeners within the same service instance.
 * Use for: analytics, audit, metrics, non-critical notifications
 */

// Toto domain events
export type TotoEventType = 'toto.created' | 'toto.updated' | 'toto.deleted' | 'toto.uploaded';

// Campaign domain events
export type CampaignEventType =
    | 'campaign.created'
    | 'campaign.updated'
    | 'campaign.activated'
    | 'campaign.paused'
    | 'campaign.completed'
    | 'campaign.deleted';

// Referral domain events
export type ReferralEventType = 'referral.created' | 'referral.clicked' | 'referral.converted' | 'referral.rewarded' | 'referral.expired';

// User domain events
export type UserEventType =
    | 'user.created'
    | 'user.updated'
    | 'user.activated'
    | 'user.deactivated'
    | 'user.deleted'
    | 'user.registered'
    | 'user.role_changed'
    | 'user.removed'
    | 'user.disabled'
    | 'user.enabled'
    | 'user.invited'
    | 'user.anonymised'
    | 'user.signin_reminder_requested';

// API Key domain events
export type ApiKeyEventType = 'api-key.created' | 'api-key.updated' | 'api-key.deleted' | 'api-key.rotated';

// Tenant Setting domain events
export type TenantSettingEventType = 'tenant-setting.created' | 'tenant-setting.updated' | 'tenant-setting.deleted';

// Notification domain events
export type NotificationEventType = 'notification.updated' | 'notification.sent';

// Invitation domain events
export type InvitationEventType = 'invitation.created' | 'invitation.accepted' | 'invitation.revoked' | 'invitation.rejected' | 'invitation.resent';

// DNS domain events
export type DnsEventType = 'dns.reserved' | 'dns.released' | 'dns.domain-added' | 'dns.domain-verified' | 'dns.domain-removed';

// Tenant domain events
export type TenantEventType =
    | 'tenant.created'
    | 'tenant.updated'
    | 'tenant.settings_updated'
    | 'tenant.plan_state_changed'
    | 'tenant.closing'
    | 'tenant.closed'
    | 'tenant.closure_cancelled'
    | 'tenant.deleted'
    | 'tenant.suspended'
    | 'tenant.unsuspended'
    | 'tenant.locked'
    | 'tenant.unlocked'
    | 'tenant.deletion-scheduled'
    | 'tenant.deletion-cancelled'
    | 'tenant.ownership-transferred'
    | 'tenant.domain-verified'
    | 'tenant.restricted'
    | 'tenant.restored'
    | 'tenant.payment-status-changed'
    | 'tenant.widget_secret_revealed'
    | 'tenant.widget_secret_rotated'
    | 'tenant.owner_setup_link_issued'
    | 'platform.access_granted';

// Billing domain events
export type BillingEventType =
    | 'billing.created'
    | 'billing.updated'
    | 'billing.cancelled'
    | 'billing.changed'
    | 'billing.upgraded'
    | 'billing.downgrade-scheduled';

// Subscription domain events
export type SubscriptionEventType =
    | 'subscription.created'
    | 'subscription.changed'
    | 'subscription.cancelled'
    | 'subscription.upgraded'
    | 'subscription.downgrade-cancelled'
    | 'subscription.reactivated'
    | 'subscription.downgrade-scheduled';

// Trial domain events
export type TrialEventType = 'trial.reminder' | 'trial.expired';

// Payment domain events
export type PaymentEventType = 'payment.failed' | 'payment.restored';

// Email event types
export type EmailEventType = 'email.sent' | 'email.failed' | 'email.received';

// All domain events (EventEmitter2)
export type DomainEventType =
    | TotoEventType
    | CampaignEventType
    | ReferralEventType
    | UserEventType
    | ApiKeyEventType
    | TenantSettingEventType
    | NotificationEventType
    | InvitationEventType
    | DnsEventType
    | TenantEventType
    | BillingEventType
    | SubscriptionEventType
    | TrialEventType
    | PaymentEventType
    | EmailEventType;

// ============================================================================
// EVENT TYPES - SQS (Cross-Service Async Messages)
// ============================================================================

/**
 * SQS event types for cross-service communication.
 * These are sent via AWS SQS to other microservices.
 * Use for: cross-service notifications, async processing, workflows
 */

// Cross-service toto events
export type TotoSqsEventType = 'toto.created' | 'toto.updated' | 'toto.deleted' | 'toto.uploaded';

// Cross-service campaign events
export type CampaignSqsEventType = 'campaign.created' | 'campaign.updated' | 'campaign.activated' | 'campaign.paused';

// Analytics events (sent to analytics service)
export type AnalyticsSqsEventType = 'analytics.event';
export const AnalyticsSqsEvents = {
    EVENT: 'analytics.event' as AnalyticsSqsEventType
} as const;

// Email service events (sent to notification-webhook service)
export type EmailSqsEventType = 'email.send';
export const EmailSqsEvents = {
    SEND: 'email.send' as EmailSqsEventType
} as const;

// All SQS events
export type SqsEventType = TotoSqsEventType | CampaignSqsEventType | AnalyticsSqsEventType | EmailSqsEventType;

// ============================================================================
// EVENT DELIVERY PRIORITY
// ============================================================================

/**
 * Event delivery priority for email events
 */
export type EmailPriority = 'critical' | 'high' | 'normal' | 'low';

/**
 * Email delivery strategy
 */
export type EmailDeliveryStrategy =
    | 'guaranteed' // SQS + DLQ (critical emails)
    | 'best-effort'; // Fire-and-forget HTTP (marketing emails)

// ============================================================================
// MESSAGING TYPES - QUEUE & TOPIC NAMES
// ============================================================================

/**
 * SQS Queue name constants — one FIFO queue per destination service.
 * The eventType field in the message envelope routes logic on the consumer side.
 */

// Inter-service queues (FIFO)
export const TENANT_SVC_FIFO = 'tenant-svc.fifo' as const;
/** The platform audit sink's input: `audit.logged` records from the other services (US1.9.1 F1). */
export const AUDIT_TRAIL_FIFO = 'audit-trail.fifo' as const;
export const REWARD_SVC_FIFO = 'reward-svc.fifo' as const;
export const CAMPAIGN_SVC_FIFO = 'campaign-svc.fifo' as const;
export const ANALYTICS_SVC_FIFO = 'analytics-svc.fifo' as const;
export const SEGMENTATION_SVC_FIFO = 'segmentation-svc.fifo' as const;
export const REFERRAL_WORKFLOW_SVC_FIFO = 'referral-workflow-svc.fifo' as const;
export const NOTIFICATION_WEBHOOK_SVC_FIFO = 'notification-webhook-svc.fifo' as const;
export const AI_INTELLIGENCE_SVC_FIFO = 'ai-intelligence-svc.fifo' as const;

export type SqsQueueName =
    | typeof TENANT_SVC_FIFO
    | typeof REWARD_SVC_FIFO
    | typeof CAMPAIGN_SVC_FIFO
    | typeof ANALYTICS_SVC_FIFO
    | typeof SEGMENTATION_SVC_FIFO
    | typeof REFERRAL_WORKFLOW_SVC_FIFO
    | typeof NOTIFICATION_WEBHOOK_SVC_FIFO
    | typeof AI_INTELLIGENCE_SVC_FIFO;

/**
 * SNS topics tenant-service publishes to. Architecture §3.2 gives it exactly one: `tenant-events`
 * (logical name; the AWS topic is `tenant-events.fifo`, mapped through SNS_TOPICS). Every published event,
 * identity and billing alike, goes there through the transactional outbox; consumers filter on the
 * `eventType` message attribute.
 */
export const TENANT_EVENTS_TOPIC = 'tenant-events' as const;

export type SnsTopicName = typeof TENANT_EVENTS_TOPIC;

/**
 * Combined event type for all messaging (SQS/SNS/EventEmitter)
 * Use this for type-safe event type parameters
 */
export type EventType = DomainEventType | SqsEventType;

// ============================================================================
// SQS MESSAGE TYPES (for @ssut/nestjs-sqs)
// ============================================================================

export type SqsMessageHandlerMeta = {
    queueName: SqsQueueName;
    batchSize?: number;
    visibilityTimeout?: number;
};

// ============================================================================
// SIDE EFFECTS / OUTBOX PATTERN TYPES
// ============================================================================

/**
 * Side effect types for outbox pattern
 * Defines the type of side effect to execute
 */
export type SideEffectType = 'sqs' | 'sns' | 'email' | 'audit' | 'keto';

/**
 * Side effect processing status
 */
export type SideEffectStatus = 'pending' | 'processing' | 'completed' | 'failed';

// ============================================================================
// BULLMQ QUEUE NAMES
// ============================================================================

/**
 * BullMQ queue names for background job processing
 */
export const BILLING_USAGE_QUEUE = 'billing-usage-queue';
export const TENANT_DELETION_QUEUE = 'tenant-deletion-queue';
export const TENANT_UNLOCK_QUEUE = 'tenant-unlock-queue';
export const INVITATION_QUEUE = 'invitation-queue';
/** Starts the data-subject requests whose Temporal workflow could not be started when they were submitted. */
export const DATA_SUBJECT_REQUEST_QUEUE = 'data-subject-request-queue';

/**
 * BullMQ job names for billing jobs
 */
export const PAYMENT_STATUS_ESCALATION_JOB = 'payment-status-escalation';
export const TRIAL_LIFECYCLE_JOB = 'trial-lifecycle';
export const PLAN_STRIPE_SYNC_JOB = 'plan-stripe-sync';
export const INVITATION_EXPIRY_JOB = 'invitation-expiry-job';
export const DATA_SUBJECT_REQUEST_SWEEP_JOB = 'data-subject-request-sweep';

// ============================================================================
// ERROR MESSAGES
// ============================================================================

export const NO_STRIPE_CUSTOMER_ERROR = 'No Stripe customer configured for this tenant';

/**
 * All BullMQ queue names
 */
export type BullMQQueueName =
    | typeof BILLING_USAGE_QUEUE
    | typeof TENANT_DELETION_QUEUE
    | typeof TENANT_UNLOCK_QUEUE
    | typeof INVITATION_QUEUE
    | typeof DATA_SUBJECT_REQUEST_QUEUE;

// ============================================================================
// BULLMQ JOB DATA TYPES
// ============================================================================

/**
 * Billing usage job data
 */
export type BillingUsageJobData = {
    tenantId: string;
    metricName: string;
    increment: number;
    timestamp: Date;
};

/**
 * Tenant unlock job data
 */
export type TenantUnlockJobData = {
    tenantId: string;
    unlockAt: Date;
};

/**
 * Invitation job data
 */
export type InvitationJobData = {
    invitationId: string;
    tenantId: string;
    email: string;
    expiresAt: Date;
};
