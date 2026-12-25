import { mock, MockProxy } from 'jest-mock-extended';

import { DatabaseService } from '@app/database/database.service';
import { TransactionEventEmitterService } from '@common/events/transaction-event-emitter.service';
import { hashEmail } from '@common/helper/keyed-hash';
import { JsonService } from '@common/helper/json.service';
import { AppLoggerService } from '@common/logging/app-logger.service';
import { CONSENT_RECORDED } from '@domains/compliance';
import { ReferralArrService } from '@app/features/billing/referral-arr.service';
import { ApiKeyService } from '@app/features/api-key/api-key.service';

import { ConsentConsumer } from './consent.consumer';
import { ConsentService } from './consent.service';

const TENANT = 't1';
const EMAIL = 'ada@acme.io';
const HASH = hashEmail(EMAIL, TENANT, 'a'.repeat(64));
const NOW = new Date('2026-10-21T10:00:00Z');

const logger = () => mock<AppLoggerService>();

describe('ConsentService — the consent registry', () => {
    const signal = (overrides: Record<string, unknown> = {}) => ({
        tenantId: TENANT,
        subjectEmailHash: HASH,
        subjectExternalId: null,
        trackingConsent: 'granted',
        marketingConsent: null,
        consentSource: 'cmp_banner',
        recordedAt: NOW,
        ...overrides
    });

    let prisma: MockProxy<DatabaseService>;
    let txEvents: MockProxy<TransactionEventEmitterService>;
    let create: jest.Mock;
    let service: ConsentService;

    beforeEach(() => {
        create = jest.fn(({ data }: { data: Record<string, unknown> }) => Promise.resolve({ id: 'cs1', ...data }));
        prisma = mock<DatabaseService>();
        Object.assign(prisma, {
            consent: { findFirst: jest.fn().mockResolvedValue(null) },
            $transaction: jest.fn((fn: (tx: unknown) => Promise<unknown>) => fn({ consent: { create } }))
        });
        txEvents = mock<TransactionEventEmitterService>();
        service = new ConsentService(prisma, txEvents, logger());
    });

    it('records the subject’s first signal and publishes consent.recorded', async () => {
        await expect(service.record(signal())).resolves.toBe('recorded');

        expect(create).toHaveBeenCalledWith({ data: expect.objectContaining({ trackingConsent: 'granted', withdrawnAt: null }) });
        expect(txEvents.emitAfterCommit).toHaveBeenCalledWith(CONSENT_RECORDED, expect.objectContaining({ tenantId: TENANT }));
    });

    /** Almost every touch repeats a decision already on file; the table grows with changes, not traffic. */
    it('drops a signal that repeats what is already on file', async () => {
        (prisma.consent.findFirst as jest.Mock).mockResolvedValue({
            trackingConsent: 'granted',
            marketingConsent: null,
            consentSource: 'cmp_banner'
        });

        await expect(service.record(signal())).resolves.toBe('unchanged');
        expect(create).not.toHaveBeenCalled();
    });

    it('records a withdrawal as a new row carrying its timestamp, never as an edit', async () => {
        (prisma.consent.findFirst as jest.Mock).mockResolvedValue({
            trackingConsent: 'granted',
            marketingConsent: null,
            consentSource: 'cmp_banner'
        });

        await expect(service.record(signal({ trackingConsent: 'denied' }))).resolves.toBe('recorded');
        expect(create).toHaveBeenCalledWith({ data: expect.objectContaining({ trackingConsent: 'denied', withdrawnAt: NOW }) });
    });

    it('matches the subject on the email hash when there is one, and on the client’s id otherwise', async () => {
        await service.record(signal());
        await service.record(signal({ subjectEmailHash: null, subjectExternalId: 'cust-9' }));

        const [first, second] = (prisma.consent.findFirst as jest.Mock).mock.calls.map(([args]) => args.where);
        expect(first).toEqual({ tenantId: TENANT, subjectEmailHash: HASH });
        expect(second).toEqual({ tenantId: TENANT, subjectExternalId: 'cust-9' });
    });

    it.each([
        ['a status that is not one of the three', signal({ trackingConsent: 'maybe' })],
        ['no subject at all', signal({ subjectEmailHash: null })]
    ])('ignores %s', async (_case, input) => {
        await expect(service.record(input)).resolves.toBe('ignored');
        expect(create).not.toHaveBeenCalled();
    });
});

describe('ConsentConsumer — reading consent off the bus', () => {
    let consent: MockProxy<ConsentService>;
    let referralArr: MockProxy<ReferralArrService>;
    let apiKeys: MockProxy<ApiKeyService>;
    let consumer: ConsentConsumer;
    let records: { record: jest.Mock };

    beforeEach(() => {
        consent = mock<ConsentService>();
        consent.record.mockResolvedValue('recorded');
        referralArr = mock<ReferralArrService>();
        referralArr.record.mockResolvedValue('applied');
        apiKeys = mock<ApiKeyService>();
        apiKeys.recordScriptLoaded.mockResolvedValue(true);
        records = { record: jest.fn().mockResolvedValue(true) };
        consumer = new ConsentConsumer(
            consent,
            records as never,
            referralArr,
            apiKeys,
            { runWithContext: (_: unknown, work: () => Promise<unknown>) => work() } as never,
            new JsonService(),
            logger(),
            { getOrThrow: () => 'a'.repeat(64) } as never
        );
    });

    const deliver = (body: unknown) => consumer.handle({ Body: JSON.stringify(body) });

    it('hashes the invitee’s address and passes the hash on, never the address', async () => {
        await deliver({
            event_type: 'referral.link.clicked',
            occurred_at: NOW.toISOString(),
            tenant: { tenant_id: TENANT },
            consent: { tracking_consent: 'granted', marketing_consent: 'denied', consent_source: 'cmp_banner' },
            invitee_email: EMAIL
        });

        expect(consent.record).toHaveBeenCalledWith({
            tenantId: TENANT,
            subjectEmailHash: HASH,
            subjectExternalId: null,
            trackingConsent: 'granted',
            marketingConsent: 'denied',
            consentSource: 'cmp_banner',
            recordedAt: NOW
        });
    });

    it("hands Ingestion's own consent.recorded to the registry of purposes (v5.7 R-PRT-02)", async () => {
        const payload = { tenant_id: TENANT, purpose: 'program_terms', notice_version: 'de-2026-11' };

        await deliver({ messageId: 'm1', eventType: 'consent.recorded', tenantId: TENANT, payload });

        expect(records.record).toHaveBeenCalledWith(payload);
        expect(consent.record).not.toHaveBeenCalled();
    });

    /** Ingestion publishes the canonical envelope and the flat keys it has always emitted (§2.6). */
    it('reads the flat keys too, which ingestion still publishes alongside the envelope', async () => {
        await deliver({ tenantId: TENANT, consent_status: 'denied', occurred_at: NOW.toISOString(), invitee_external_id: 'cust-9' });

        expect(consent.record).toHaveBeenCalledWith(expect.objectContaining({ trackingConsent: 'denied', subjectExternalId: 'cust-9' }));
    });

    it.each([
        ['an event with no consent block', { tenant: { tenant_id: TENANT }, event_type: 'reward.earned' }],
        ['an event with no tenant', { consent: { tracking_consent: 'granted' } }]
    ])('passes over %s without failing the message', async (_case, body) => {
        await expect(deliver(body)).resolves.toBeUndefined();
        expect(consent.record).not.toHaveBeenCalled();
    });

    it('passes over a body that is not JSON at all', async () => {
        await expect(consumer.handle({ Body: 'not json' })).resolves.toBeUndefined();
        expect(consent.record).not.toHaveBeenCalled();
    });

    it('falls back to the event’s own time when the capture time is missing or unusable', async () => {
        jest.useFakeTimers().setSystemTime(NOW);
        await deliver({ tenant: { tenant_id: TENANT }, consent: { tracking_consent: 'granted' }, invitee_email: EMAIL });

        expect(consent.record).toHaveBeenCalledWith(expect.objectContaining({ recordedAt: NOW }));
        jest.useRealTimers();
    });

    describe('v5.3 analytics.referral_arr_computed, on the same queue (R-ACT-10)', () => {
        it("records the canonical envelope for the event's tenant and reads no consent from it", async () => {
            await deliver({
                event_type: 'analytics.referral_arr_computed',
                tenant: { tenant_id: TENANT },
                properties: { tenant_id: TENANT, referral_arr_12m: 4_200_000, currency: 'EUR', computed_at: NOW.toISOString() }
            });

            expect(referralArr.record).toHaveBeenCalledWith({ tenantId: TENANT, referralArr12m: 4_200_000, computedAt: NOW });
            expect(consent.record).not.toHaveBeenCalled();
        });

        it('reads the flat keys too', async () => {
            await deliver({ event_type: 'analytics.referral_arr_computed', tenant_id: TENANT, referral_arr_12m: 0, computed_at: NOW.toISOString() });

            expect(referralArr.record).toHaveBeenCalledWith({ tenantId: TENANT, referralArr12m: 0, computedAt: NOW });
        });

        it.each([
            ['no tenant', { referral_arr_12m: 1, computed_at: NOW.toISOString() }],
            ['no ARR', { tenant_id: TENANT, computed_at: NOW.toISOString() }],
            ['a negative ARR', { tenant_id: TENANT, referral_arr_12m: -1, computed_at: NOW.toISOString() }],
            ['a fractional ARR', { tenant_id: TENANT, referral_arr_12m: 1.5, computed_at: NOW.toISOString() }],
            ['no computation time', { tenant_id: TENANT, referral_arr_12m: 1 }]
        ])('passes over an event with %s without failing the message', async (_case, fields) => {
            await expect(deliver({ event_type: 'analytics.referral_arr_computed', ...fields })).resolves.toBeUndefined();
            expect(referralArr.record).not.toHaveBeenCalled();
        });
    });

    describe('v5.3 sdk.script_loaded, on the same queue (R-SDK-09)', () => {
        const event = {
            event_type: 'sdk.script_loaded',
            tenant: { tenant_id: TENANT },
            properties: {
                tenant_id: TENANT,
                publishable_key_id: 'key-pub-1',
                origins: ['https://www.acme.com'],
                first_loaded_at: NOW.toISOString()
            }
        };

        it("records the key's first load and origins from Event Ingestion's system envelope, and reads no consent", async () => {
            await deliver({ messageId: 'm1', eventType: 'sdk.script_loaded', tenantId: TENANT, payload: event });

            expect(apiKeys.recordScriptLoaded).toHaveBeenCalledWith({
                tenantId: TENANT,
                publishableKeyId: 'key-pub-1',
                origins: ['https://www.acme.com'],
                firstLoadedAt: NOW
            });
            expect(consent.record).not.toHaveBeenCalled();
        });

        it('reads the bare event too', async () => {
            await deliver(event);
            expect(apiKeys.recordScriptLoaded).toHaveBeenCalledWith(expect.objectContaining({ publishableKeyId: 'key-pub-1' }));
        });

        it('passes over an event without a key without failing the message', async () => {
            await expect(deliver({ ...event, properties: { ...event.properties, publishable_key_id: undefined } })).resolves.toBeUndefined();
            expect(apiKeys.recordScriptLoaded).not.toHaveBeenCalled();
        });
    });
});
