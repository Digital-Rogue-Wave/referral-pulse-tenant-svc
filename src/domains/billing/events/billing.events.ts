import { BaseDomainEvent } from '@domains/common/events';

export class SubscriptionChangedEvent extends BaseDomainEvent {
    readonly eventType = 'subscription.changed' as const;

    constructor(
        public readonly aggregateId: string,
        public readonly tenantId: string,
        public readonly billingPlan: string,
        public readonly subscriptionStatus: string,
        public readonly stripeSubscriptionId?: string,
        public readonly stripeCustomerId?: string,
        public readonly currentPeriodStart?: Date,
        public readonly currentPeriodEnd?: Date,
        public readonly stripeEventId?: string,
        public readonly userId?: string
    ) {
        super();
    }
}

export class SubscriptionCreatedEvent extends BaseDomainEvent {
    readonly eventType = 'subscription.created' as const;

    constructor(
        public readonly aggregateId: string,
        public readonly tenantId: string,
        public readonly billingPlan: string,
        public readonly subscriptionStatus: string,
        public readonly stripeSubscriptionId?: string,
        public readonly stripeCustomerId?: string,
        public readonly currentPeriodStart?: Date,
        public readonly currentPeriodEnd?: Date,
        public readonly stripeEventId?: string,
        public readonly userId?: string
    ) {
        super();
    }
}

export class SubscriptionCancelledEvent extends BaseDomainEvent {
    readonly eventType = 'subscription.cancelled' as const;

    constructor(
        public readonly aggregateId: string,
        public readonly tenantId: string,
        public readonly cancelledAt: string,
        public readonly cancellationEffectiveAt: string,
        public readonly stripeSubscriptionId?: string,
        public readonly billingPlan?: string,
        public readonly reason?: string,
        public readonly userId?: string
    ) {
        super();
    }
}

export class TenantPaymentStatusChangedEvent extends BaseDomainEvent {
    readonly eventType = 'tenant.payment-status-changed' as const;

    constructor(
        public readonly aggregateId: string,
        public readonly tenantId: string,
        public readonly previousStatus: string,
        public readonly nextStatus: string,
        public readonly changedAt: string,
        public readonly reason?: string,
        public readonly userId?: string,
        public readonly stripeCustomerId?: string,
        public readonly stripeSubscriptionId?: string,
        public readonly stripeInvoiceId?: string,
        public readonly stripePaymentIntentId?: string,
        public readonly nextPaymentAttemptAt?: string | null
    ) {
        super();
    }
}

export class TrialReminderEvent extends BaseDomainEvent {
    readonly eventType = 'trial.reminder' as const;

    constructor(
        public readonly aggregateId: string,
        public readonly tenantId: string,
        public readonly trialEndsAt: string,
        public readonly daysRemaining: number,
        public readonly triggeredAt: string,
        public readonly userId?: string
    ) {
        super();
    }
}

export class TrialExpiredEvent extends BaseDomainEvent {
    readonly eventType = 'trial.expired' as const;

    constructor(
        public readonly aggregateId: string,
        public readonly tenantId: string,
        public readonly trialEndsAt: string,
        public readonly triggeredAt: string,
        public readonly userId?: string
    ) {
        super();
    }
}

/** Stripe needs the customer to authenticate a payment (SCA / 3-D Secure) before it can be collected. */
export class PaymentActionRequiredEvent extends BaseDomainEvent {
    readonly eventType = 'payment.action_required' as const;

    constructor(
        public readonly aggregateId: string,
        public readonly tenantId: string,
        public readonly stripeEventId: string,
        public readonly stripeInvoiceId: string,
        public readonly hostedInvoiceUrl: string | null,
        public readonly amountDue: number,
        public readonly currency: string
    ) {
        super();
    }
}

/** A card payment was disputed (chargeback) or a dispute was decided. */
export class PaymentDisputedEvent extends BaseDomainEvent {
    readonly eventType = 'payment.disputed' as const;

    constructor(
        public readonly aggregateId: string,
        public readonly tenantId: string,
        public readonly stripeEventId: string,
        public readonly phase: 'opened' | 'closed',
        public readonly disputeId: string,
        public readonly chargeId: string,
        public readonly amount: number,
        public readonly currency: string,
        public readonly reason: string,
        public readonly disputeStatus: string
    ) {
        super();
    }
}

/** A payment was refunded, fully or in part. */
export class PaymentRefundedEvent extends BaseDomainEvent {
    readonly eventType = 'payment.refunded' as const;

    constructor(
        public readonly aggregateId: string,
        public readonly tenantId: string,
        public readonly stripeEventId: string,
        public readonly chargeId: string,
        public readonly amountRefunded: number,
        public readonly currency: string,
        public readonly fullyRefunded: boolean
    ) {
        super();
    }
}

export const BillingEvents = {
    SUBSCRIPTION_CHANGED: 'subscription.changed',
    SUBSCRIPTION_CREATED: 'subscription.created',
    SUBSCRIPTION_CANCELLED: 'subscription.cancelled',
    TENANT_PAYMENT_STATUS_CHANGED: 'tenant.payment-status-changed',
    TRIAL_REMINDER: 'trial.reminder',
    TRIAL_EXPIRED: 'trial.expired',
    PAYMENT_ACTION_REQUIRED: 'payment.action_required',
    PAYMENT_DISPUTED: 'payment.disputed',
    PAYMENT_REFUNDED: 'payment.refunded'
} as const;
