import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { AllConfigType } from '@app/config/config.type';

import type { Message } from '@aws-sdk/client-sqs';
import { SqsConsumerEventHandler, SqsMessageHandler } from '@ssut/nestjs-sqs';

import { TENANT_SVC_FIFO } from '@app/types';
import { PLAN_CAP_CURRENCY } from '@common/enums/billing.enum';
import { hashEmail } from '@common/helper/keyed-hash';
import { JsonService } from '@common/helper/json.service';
import { TenantContextService } from '@common/tenant-aware/tenant-context.service';
import { AppLoggerService } from '@common/logging/app-logger.service';

import { ReferralArrService, type ReferralArrSignal } from '@app/features/billing/referral-arr.service';
import { ApiKeyService } from '@app/features/api-key/api-key.service';
import { originList } from '@domains/api-key';

import { CONSENT_RECORDED } from '@domains/compliance';

import { ConsentRecordService, type ConsentRecordSignal } from './consent-record.service';
import { ConsentService, type ConsentSignal } from './consent.service';

/**
 * The parts of an Event Ingestion event this service reads. Both spellings are accepted because
 * ingestion publishes the canonical Event Model envelope *and* the flat keys it has always emitted
 * (Event Model §2.6 forbids removing a field), and nothing says which one a given producer sends.
 */
interface IngestionEvent {
    event_type?: string;
    occurred_at?: string;
    tenant?: { tenant_id?: string };
    tenantId?: string;
    consent?: { tracking_consent?: string; marketing_consent?: string; consent_source?: string; consent_recorded_at?: string };
    consent_status?: string;
    invitee_email?: string;
    invitee_external_id?: string;
    /** `analytics.referral_arr_computed` (v5.3 Event Model): flat, or under `properties` in the canonical envelope. */
    tenant_id?: string;
    referral_arr_12m?: number;
    /** v5.5: always `EUR`, converted at the rate of `fx_date`. */
    currency?: string;
    computed_at?: string;
    properties?: {
        tenant_id?: string;
        referral_arr_12m?: number;
        currency?: string;
        computed_at?: string;
        /** `sdk.script_loaded` (v5.3 Event Model). */
        publishable_key_id?: string;
        origins?: unknown;
        first_loaded_at?: string;
    };
    /** Event Ingestion's system envelope (`publishSystem`): the event travels under `payload`. */
    eventType?: string;
    payload?: IngestionEvent;
}

const REFERRAL_ARR_COMPUTED = 'analytics.referral_arr_computed';
const SDK_SCRIPT_LOADED = 'sdk.script_loaded';

/**
 * Keeps the consent registry current from the bus.
 *
 * API Contract §3.15 is explicit that "Consent is a field on touch events (captured from CMP by JS
 * SDK), not a standalone resource" — there is no endpoint to write consent to. R-CPL-01 nevertheless
 * makes this service the registry's owner, so the only way to hold it is to read the touch events,
 * which is why this service now consumes a queue at all (NOTE.md §V5.16).
 *
 * The invitee's address arrives in the clear and is hashed before anything else happens to it: the
 * registry stores `subject_email_hash` and nothing here logs the address.
 */
@Injectable()
export class ConsentConsumer {
    constructor(
        private readonly consent: ConsentService,
        private readonly records: ConsentRecordService,
        private readonly referralArr: ReferralArrService,
        private readonly apiKeys: ApiKeyService,
        private readonly tenantContext: TenantContextService,
        private readonly json: JsonService,
        private readonly logger: AppLoggerService,
        private readonly config: ConfigService<AllConfigType>
    ) {
        this.logger.setContext(ConsentConsumer.name);
    }

    @SqsMessageHandler(TENANT_SVC_FIFO, false)
    async handle(message: Message): Promise<void> {
        // nestjs-sqs binds one handler per queue, so the queue's other inbound event (v5.3 Architecture §2) is routed here.
        const event = message.Body ? this.json.safeParse<IngestionEvent>(message.Body) : undefined;
        if (event?.event_type === REFERRAL_ARR_COMPUTED) {
            await this.recordReferralArr(event);
            return;
        }
        if (event?.eventType === SDK_SCRIPT_LOADED || event?.event_type === SDK_SCRIPT_LOADED) {
            await this.recordScriptLoaded(event.payload ?? event);
            return;
        }
        if (event?.eventType === CONSENT_RECORDED) {
            const signal = event.payload as unknown as ConsentRecordSignal;
            await this.tenantContext.runWithContext({ tenantId: signal.tenant_id }, () => this.records.record(signal));
            return;
        }
        const signal = this.toSignal(message);
        if (!signal) {
            return;
        }
        // Off the bus there is no request tenant: the signal's own tenant scopes the write (row-level security).
        const outcome = await this.tenantContext.runWithContext({ tenantId: signal.tenantId }, () => this.consent.record(signal));
        if (outcome === 'ignored') {
            this.logger.debug('A consent signal named no subject, or no recognised status', { tenantId: signal.tenantId });
        }
    }

    /**
     * A message that is not an event, or an event with no consent block, is not an error: this queue
     * carries whatever the bus fans out to this service, and consent is one field on some of it.
     */
    private toSignal(message: Message): ConsentSignal | null {
        const event = message.Body ? this.json.safeParse<IngestionEvent>(message.Body) : undefined;
        const tenantId = event?.tenant?.tenant_id ?? event?.tenantId;
        const trackingConsent = event?.consent?.tracking_consent ?? event?.consent_status;
        if (!event || !tenantId || !trackingConsent) {
            return null;
        }
        return {
            tenantId,
            subjectEmailHash: event.invitee_email
                ? hashEmail(event.invitee_email, tenantId, this.config.getOrThrow('compliance.emailHashKey', { infer: true }))
                : null,
            subjectExternalId: event.invitee_external_id ?? null,
            trackingConsent,
            marketingConsent: event.consent?.marketing_consent ?? null,
            consentSource: event.consent?.consent_source ?? null,
            // §2.4's `consent_recorded_at` is "when the signal was captured", which is the timestamp
            // the registry wants; ingestion does not populate it today, so the event's own time stands in.
            recordedAt: toDate(event.consent?.consent_recorded_at ?? event.occurred_at)
        };
    }

    private async recordReferralArr(event: IngestionEvent): Promise<void> {
        const signal = toReferralArrSignal(event);
        if (!signal) {
            this.logger.warn(`An ${REFERRAL_ARR_COMPUTED} event without a tenant, an ARR in euros or a computation time was ignored`);
            return;
        }
        const outcome = await this.tenantContext.runWithContext({ tenantId: signal.tenantId }, () => this.referralArr.record(signal));
        if (outcome !== 'applied') {
            this.logger.debug(`${REFERRAL_ARR_COMPUTED} not applied: ${outcome}`, { tenantId: signal.tenantId });
        }
    }

    /** v5.3: the key keeps when the SDK first called under it and from which origins (the widget status). */
    private async recordScriptLoaded(event: IngestionEvent): Promise<void> {
        const p = event.properties;
        const tenantId = p?.tenant_id ?? event.tenant?.tenant_id;
        const firstLoadedAt = p?.first_loaded_at ? new Date(p.first_loaded_at) : undefined;
        if (!tenantId || !p?.publishable_key_id || !firstLoadedAt || Number.isNaN(firstLoadedAt.getTime())) {
            this.logger.warn(`An ${SDK_SCRIPT_LOADED} event without a tenant, a key or a first load was ignored`);
            return;
        }
        const recorded = await this.apiKeys.recordScriptLoaded({
            tenantId,
            publishableKeyId: p.publishable_key_id,
            origins: originList(p.origins) ?? [],
            firstLoadedAt
        });
        if (!recorded) {
            this.logger.debug(`${SDK_SCRIPT_LOADED} names no live publishable key of the tenant`, { tenantId });
        }
    }

    @SqsConsumerEventHandler(TENANT_SVC_FIFO, 'error')
    onError(error: Error): void {
        this.logger.error(`SQS consumer error on ${TENANT_SVC_FIFO}: ${error.message}`, error.stack);
    }

    @SqsConsumerEventHandler(TENANT_SVC_FIFO, 'processing_error')
    onProcessingError(error: Error): void {
        this.logger.error(`Could not process a message from ${TENANT_SVC_FIFO}: ${error.message}`, error.stack);
    }
}

function toReferralArrSignal(event: IngestionEvent): ReferralArrSignal | null {
    const tenantId = event.tenant?.tenant_id ?? event.properties?.tenant_id ?? event.tenant_id;
    const referralArr12m = event.properties?.referral_arr_12m ?? event.referral_arr_12m;
    const currency = event.properties?.currency ?? event.currency ?? PLAN_CAP_CURRENCY;
    const computedAt = new Date(event.properties?.computed_at ?? event.computed_at ?? '');
    // The plan caps are in euros: an amount in anything else cannot be compared with them (v5.5 Event Model).
    if (
        currency !== PLAN_CAP_CURRENCY ||
        !tenantId ||
        !Number.isSafeInteger(referralArr12m) ||
        referralArr12m! < 0 ||
        Number.isNaN(computedAt.getTime())
    ) {
        return null;
    }
    return { tenantId, referralArr12m: referralArr12m!, computedAt };
}

function toDate(value: string | undefined): Date {
    const parsed = value ? new Date(value) : new Date();
    return Number.isNaN(parsed.getTime()) ? new Date() : parsed;
}
