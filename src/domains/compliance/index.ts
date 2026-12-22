import { BaseDomainEvent } from '@domains/common/events';

export * from './data-subject-request';

/** Event Model §2.4 — `consent.tracking_consent` / `consent.marketing_consent`. */
export enum ConsentStatus {
    GRANTED = 'granted',
    DENIED = 'denied',
    PENDING = 'pending'
}

/** Event Model §2.4 — `consent.consent_source`. */
export enum ConsentSource {
    CMP_BANNER = 'cmp_banner',
    SIGNUP_FORM = 'signup_form',
    API = 'api',
    WIDGET = 'widget',
    INHERITED = 'inherited',
    UNSUBSCRIBE_LINK = 'unsubscribe_link'
}

export interface ConsentProps {
    id: string;
    tenantId: string;
    subjectId: string | null;
    subjectEmailHash: string | null;
    subjectExternalId: string | null;
    trackingConsent: string;
    marketingConsent: string | null;
    consentSource: string | null;
    recordedAt: Date;
    withdrawnAt: Date | null;
}

export const CONSENT_RECORDED = 'consent.recorded';

/** v5.7 Event Model §5.11 `consent.recorded`. */
export class ConsentRecordedEvent extends BaseDomainEvent {
    readonly eventType = CONSENT_RECORDED;

    constructor(
        public readonly aggregateId: string,
        public readonly tenantId: string,
        public readonly payload: {
            subjectEmailHash: string | null;
            subjectExternalId: string | null;
            trackingConsent: string;
            marketingConsent: string | null;
            consentSource: string | null;
            recordedAt: Date;
        }
    ) {
        super();
    }
}
