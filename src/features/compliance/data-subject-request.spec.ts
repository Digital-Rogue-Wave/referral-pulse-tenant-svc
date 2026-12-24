import { ConfigService } from '@nestjs/config';

import { mock, MockProxy } from 'jest-mock-extended';

import { DatabaseService } from '@app/database/database.service';
import { ServiceTokenProvider } from '@common/clients/service-token.provider';
import { TransactionEventEmitterService } from '@common/events/transaction-event-emitter.service';
import { hashEmail } from '@common/helper/keyed-hash';
import { HttpClientService } from '@common/http/http-client.service';
import { AppLoggerService } from '@common/logging/app-logger.service';
import { S3Service } from '@common/storage/s3.service';
import { TenantAwareService } from '@common/tenant-aware/tenant-aware.service';
import { TenantContextService } from '@common/tenant-aware/tenant-context.service';
import { DATA_SUBJECT_REQUESTED, DataSubjectRequestType, deadlineOf, type DataSubjectReceiptProps } from '@domains/compliance';

import { ConsentRegistryShare } from './consent-registry.share';
import { DataSubjectExportStore } from './data-subject-export.store';
import { DataSubjectRequestRunner } from './data-subject-request.runner';
import { DataSubjectRequestService } from './data-subject-request.service';
import { DataSubjectRequestStarter } from './data-subject-request.starter';
import { dataSubjectService, EXPECTED_RECEIPTS } from './data-subject-services';
import { DataSubjectClient } from './data-subject.client';

const TENANT = 't1';
const EMAIL = 'Ada@acme.io';
const KEY = 'ab'.repeat(32);
const NOW = new Date('2026-11-03T09:12:00Z');
const REF = { requestId: 'r1', tenantId: TENANT };
const ANSWER = {
    receipts: [{ store: 'postgres' as const, status: 'completed' as const, technique: 'anonymise' as const, records_affected: 3 }],
    retained: []
};

const receipt = (service: string, store = 'postgres', overrides: Partial<DataSubjectReceiptProps> = {}): DataSubjectReceiptProps => ({
    service,
    store,
    status: 'completed',
    technique: null,
    recordsAffected: 1,
    exportRef: null,
    details: null,
    retainedUnderObligation: false,
    completedAt: NOW,
    ...overrides
});
const row = (overrides: Record<string, unknown> = {}) => ({
    id: 'r1',
    tenantId: TENANT,
    type: 'erasure',
    subjectKeys: { email_hashes: ['h1'] },
    status: 'in_progress',
    requestedAt: NOW,
    deadline: deadlineOf(NOW),
    submittedBy: 'u1',
    clientReference: 'ticket-4471',
    exportRef: null,
    completedAt: null,
    receipts: [] as DataSubjectReceiptProps[],
    ...overrides
});
const everyReceipt = (overrides: Partial<DataSubjectReceiptProps> = {}) =>
    EXPECTED_RECEIPTS.map(({ service, store }) => receipt(service, store, overrides));

describe('deadlineOf — one month after the person asked (R-CPL-02)', () => {
    it.each([
        ['2026-11-03T09:12:00Z', '2026-12-03T09:12:00.000Z'],
        ['2027-01-31T10:00:00Z', '2027-02-28T10:00:00.000Z']
    ])('given %s, is %s', (asked, deadline) => {
        expect(deadlineOf(new Date(asked)).toISOString()).toBe(deadline);
    });
});

describe('DataSubjectRequestService — API §3.15', () => {
    let create: jest.Mock;
    let model: { findFirst: jest.Mock; findMany: jest.Mock };
    let starter: MockProxy<DataSubjectRequestStarter>;
    let exports: MockProxy<DataSubjectExportStore>;
    let txEvents: MockProxy<TransactionEventEmitterService>;
    let service: DataSubjectRequestService;

    beforeEach(() => {
        jest.useFakeTimers().setSystemTime(NOW);
        create = jest.fn(({ data }: { data: object }) => Promise.resolve({ ...row(), ...data }));
        model = { findFirst: jest.fn(), findMany: jest.fn() };
        const prisma = {
            dataSubjectRequest: model,
            $transaction: (work: (tx: unknown) => Promise<unknown>) => work({ dataSubjectRequest: { create } })
        };
        const tenantAware = mock<TenantAwareService>();
        tenantAware.getRequiredTenantId.mockReturnValue(TENANT);
        tenantAware.withTenantFilter.mockImplementation((where) => ({ ...where, tenantId: TENANT }) as never);
        const config = mock<ConfigService>();
        config.getOrThrow.mockReturnValue(KEY);
        starter = mock<DataSubjectRequestStarter>();
        exports = mock<DataSubjectExportStore>();
        txEvents = mock<TransactionEventEmitterService>();
        service = new DataSubjectRequestService(
            prisma as unknown as DatabaseService,
            tenantAware,
            txEvents,
            starter,
            exports,
            config as never,
            mock<AppLoggerService>()
        );
    });
    afterEach(() => jest.useRealTimers());

    it("given an email, stores its hash under the tenant's key and never the address, starts the workflow and publishes the request", async () => {
        const response = await service.create({ type: DataSubjectRequestType.ERASURE, subject: { email: EMAIL }, reference: 'ticket-4471' }, 'u1');

        const stored = create.mock.calls[0]![0].data;
        expect(stored.subjectKeys).toEqual({ email_hashes: [hashEmail(EMAIL, TENANT, KEY)] });
        expect(JSON.stringify(stored).toLowerCase()).not.toContain('ada@acme.io');
        expect(starter.start).toHaveBeenCalledWith(expect.objectContaining({ id: 'r1', tenantId: TENANT }));
        expect(txEvents.emitAfterCommit).toHaveBeenCalledWith(DATA_SUBJECT_REQUESTED, expect.objectContaining({ tenantId: TENANT, userId: 'u1' }));
        expect(response).toMatchObject({ status: 'in_progress', reference: 'ticket-4471', exportUrl: null });
        expect(response.receipts.map(({ service: name, store, status }) => ({ service: name, store, status }))).toEqual(
            EXPECTED_RECEIPTS.map((expected) => ({ ...expected, status: 'pending' }))
        );
    });

    it('given the day the person asked, counts the month from it', async () => {
        const requestedAt = new Date('2026-10-20T08:00:00Z');

        const response = await service.create({ type: DataSubjectRequestType.ACCESS, subject: { externalId: 'user_456' }, requestedAt }, 'u1');

        expect(response.deadline.toISOString()).toBe('2026-11-20T08:00:00.000Z');
    });

    it('given Temporal is unreachable, keeps the request for the sweeper', async () => {
        starter.start.mockRejectedValue(new Error('unreachable'));

        await expect(service.create({ type: DataSubjectRequestType.ACCESS, subject: { email: EMAIL } }, 'u1')).resolves.toMatchObject({
            status: 'in_progress'
        });
    });

    it.each([
        ['no key', { subject: { email: null, externalId: null } }],
        ['a date in the future', { subject: { email: EMAIL }, requestedAt: new Date(NOW.getTime() + 86_400_000) }]
    ])('given %s, refuses the request', async (_case, body) => {
        await expect(service.create({ type: DataSubjectRequestType.ERASURE, ...body }, 'u1')).rejects.toMatchObject({ status: 400 });
        expect(create).not.toHaveBeenCalled();
    });

    it('given a completed export, signs its link; what a service kept is told', async () => {
        model.findFirst.mockResolvedValue(
            row({
                type: 'access',
                status: 'completed',
                completedAt: NOW,
                exportRef: 'k',
                receipts: [receipt('reward', 'postgres', { details: { retained: ['ledger: tax law'] } })]
            })
        );
        exports.url.mockResolvedValue('https://signed');

        const response = await service.findOne('r1');

        expect(response.exportUrl).toBe('https://signed');
        expect(response.receipts).toEqual([expect.objectContaining({ service: 'reward', retained: ['ledger: tax law'] })]);
    });

    it('lists the tenant’s requests, and answers 404 for one of another tenant', async () => {
        model.findMany.mockResolvedValue([row()]);
        model.findFirst.mockResolvedValue(null);

        await expect(service.list({})).resolves.toMatchObject({ data: [{ id: 'r1' }], hasMore: false });
        expect(model.findMany.mock.calls[0]![0].where.AND[0]).toEqual({ tenantId: TENANT });
        await expect(service.findOne('other')).rejects.toMatchObject({ status: 404 });
    });
});

describe('DataSubjectRequestRunner — the steps of the workflow', () => {
    let model: { findFirst: jest.Mock; update: jest.Mock };
    let receipts: { createMany: jest.Mock };
    let client: MockProxy<DataSubjectClient>;
    let consents: MockProxy<ConsentRegistryShare>;
    let exports: MockProxy<DataSubjectExportStore>;
    let txEvents: MockProxy<TransactionEventEmitterService>;
    let runner: DataSubjectRequestRunner;
    const published = () => txEvents.emitAfterCommit.mock.calls.map(([type]) => type);

    beforeEach(() => {
        model = { findFirst: jest.fn().mockResolvedValue(row()), update: jest.fn() };
        receipts = { createMany: jest.fn() };
        const tables = { dataSubjectRequest: model, dataSubjectRequestReceipt: receipts };
        const prisma = { ...tables, $transaction: (work: (tx: unknown) => Promise<unknown>) => work(tables) };
        client = mock<DataSubjectClient>();
        client.ask.mockResolvedValue(ANSWER);
        consents = mock<ConsentRegistryShare>();
        consents.answer.mockResolvedValue(ANSWER);
        exports = mock<DataSubjectExportStore>();
        txEvents = mock<TransactionEventEmitterService>();
        runner = new DataSubjectRequestRunner(prisma as never, client, consents, exports, txEvents, mock<AppLoggerService>());
    });

    it('stores every id the person is known under next to the submitted keys', async () => {
        client.resolve.mockResolvedValue({ email_hashes: ['h1', 'h2'], participant_ids: ['p1'], invitee_ids: [] });

        await runner.resolve(REF);

        expect(model.update.mock.calls[0]![0].data).toEqual({ subjectKeys: { email_hashes: ['h1', 'h2'], participant_ids: ['p1'] } });
    });

    it('asks a service, stores its receipt and publishes it', async () => {
        await runner.ask(REF, 'reward');

        expect(client.ask).toHaveBeenCalledWith(dataSubjectService('reward'), {
            requestId: 'r1',
            tenantId: TENANT,
            type: 'erasure',
            subjectKeys: { email_hashes: ['h1'] }
        });
        expect(receipts.createMany.mock.calls[0]![0].data).toEqual([
            expect.objectContaining({ requestId: 'r1', service: 'reward', store: 'postgres', technique: 'anonymise', recordsAffected: 3 })
        ]);
        expect(published()).toEqual(['erasure.receipt']);
    });

    it('never asks a service twice, and answers for the consent registry itself', async () => {
        model.findFirst.mockResolvedValue(row({ receipts: [receipt('reward')] }));

        await runner.ask(REF, 'reward');
        await runner.ask(REF, 'tenant');

        expect(client.ask).not.toHaveBeenCalled();
        expect(consents.answer).toHaveBeenCalledTimes(1);
    });

    it('given an access request, files the data a service returns and keeps only its reference', async () => {
        model.findFirst.mockResolvedValue(row({ type: 'access' }));
        client.ask.mockResolvedValue({ ...ANSWER, data: { rewards: [{ amount: 10 }] } });
        exports.savePart.mockResolvedValue('part-key');

        await runner.ask(REF, 'reward');

        expect(exports.savePart).toHaveBeenCalledWith(TENANT, 'r1', 'reward', { rewards: [{ amount: 10 }] });
        expect(receipts.createMany.mock.calls[0]![0].data[0]).toMatchObject({ exportRef: 'part-key' });
        expect(published()).toEqual(['access.receipt']);
    });

    it('completes once every receipt is in, not before', async () => {
        model.findFirst.mockResolvedValueOnce(row({ receipts: everyReceipt().slice(1) }));
        await expect(runner.complete(REF)).rejects.toThrow('still waits for tenant/postgres');

        model.findFirst.mockResolvedValueOnce(row({ receipts: everyReceipt() }));
        await expect(runner.complete(REF)).resolves.toEqual({ exported: false });

        expect(model.update.mock.calls[0]![0].data).toMatchObject({ status: 'completed', exportRef: null });
        expect(published()).toEqual(['erasure.completed']);
    });

    it('given a person nobody knows, completes with no_data_found receipts and no export', async () => {
        model.findFirst.mockResolvedValue(row({ type: 'access', receipts: everyReceipt({ status: 'no_data_found', recordsAffected: 0 }) }));

        await expect(runner.complete(REF)).resolves.toEqual({ exported: false });
        expect(exports.join).not.toHaveBeenCalled();
    });

    it('joins the parts of an access request into one export', async () => {
        model.findFirst.mockResolvedValue(
            row({ type: 'access', receipts: [...everyReceipt().slice(1), receipt('tenant', 'postgres', { exportRef: 'part' })] })
        );
        exports.join.mockResolvedValue('export-key');
        exports.url.mockResolvedValue('https://signed');

        await expect(runner.complete(REF)).resolves.toEqual({ exported: true });

        expect(exports.join.mock.calls[0]![2]).toEqual([{ service: 'tenant', exportRef: 'part' }]);
        expect(txEvents.emitAfterCommit.mock.calls[0]![1]).toMatchObject({ payload: { exportUrl: 'https://signed' } });
    });

    it('at the deadline, records who never answered and closes the request as failed', async () => {
        model.findFirst.mockResolvedValue(row({ receipts: everyReceipt().filter(({ service }) => service !== 'ai') }));

        await runner.fail(REF);

        expect(receipts.createMany.mock.calls[0]![0].data).toEqual([expect.objectContaining({ service: 'ai', store: 'postgres', status: 'failed' })]);
        expect(model.update.mock.calls[0]![0].data).toEqual({ status: 'failed' });
    });

    it('purges the export and its parts after seven days', async () => {
        model.findFirst.mockResolvedValue(row({ exportRef: 'whole', receipts: [receipt('reward', 'postgres', { exportRef: 'part' })] }));

        await runner.purgeExport(REF);

        expect(exports.purge).toHaveBeenCalledWith(TENANT, ['whole', 'part']);
        expect(model.update.mock.calls[0]![0].data).toEqual({ exportRef: null });
    });
});

describe('DataSubjectClient — the internal contract', () => {
    const question = { requestId: 'r1', tenantId: TENANT, type: 'erasure', subjectKeys: { email_hashes: ['h1'] } };
    let http: MockProxy<HttpClientService>;
    let client: DataSubjectClient;
    const answers = (data: unknown) => http.post.mockResolvedValue({ data, status: 200, headers: {}, duration: 1 });

    beforeEach(() => {
        http = mock<HttpClientService>();
        const tokens = mock<ServiceTokenProvider>();
        tokens.authorization.mockResolvedValue('Bearer svc');
        const config = mock<ConfigService>();
        config.getOrThrow.mockReturnValue({ analytics: { url: 'http://analytics' }, referrals: { url: 'http://referrals' } });
        client = new DataSubjectClient(http, tokens, config as never);
    });

    it('asks in the wire’s snake_case, with this service’s own token', async () => {
        answers({ receipts: [ANSWER.receipts[0], { ...ANSWER.receipts[0], store: 'clickhouse', technique: 'mutation' }] });

        await client.ask(dataSubjectService('analytics'), question);

        expect(http.post).toHaveBeenCalledWith(
            'http://analytics/api/v1/internal/data-subject-requests',
            { request_id: 'r1', tenant_id: TENANT, type: 'erasure', subject_keys: { email_hashes: ['h1'] } },
            expect.objectContaining({ headers: { Authorization: 'Bearer svc' }, retries: 0 })
        );
    });

    it.each([
        ['a store without a receipt', ANSWER],
        ['an answer that is not a receipt', { status: 'ok' }]
    ])('given %s, throws so that the service is asked again', async (_case, body) => {
        answers(body);
        await expect(client.ask(dataSubjectService('analytics'), question)).rejects.toThrow();
    });

    it('resolves the person at Referral Workflow', async () => {
        answers({ subject_keys: { participant_ids: ['p1'] } });

        await expect(client.resolve(question)).resolves.toEqual({ participant_ids: ['p1'] });
        expect(http.post.mock.calls[0]![0]).toBe('http://referrals/api/v1/internal/data-subject-requests/resolve');
    });
});

describe('ConsentRegistryShare', () => {
    const keys = { email_hashes: ['h1'], participant_ids: ['p1'], invitee_ids: ['i1'] };
    const where = {
        tenantId: TENANT,
        OR: [{ subjectEmailHash: { in: ['h1'] } }, { subjectExternalId: { in: [] } }, { subjectId: { in: ['p1', 'i1'] } }]
    };

    it('deletes the person’s consent rows on erasure', async () => {
        const deleteMany = jest.fn().mockResolvedValue({ count: 2 });
        const deleteRecords = jest.fn().mockResolvedValue({ count: 1 });
        const tx = { consent: { deleteMany }, consentRecord: { deleteMany: deleteRecords } };
        const share = new ConsentRegistryShare({ $transaction: (work: (client: unknown) => unknown) => work(tx) } as never);

        await expect(share.answer({ ...REF, type: 'erasure', subjectKeys: keys })).resolves.toMatchObject({
            receipts: [{ status: 'completed', technique: 'delete', records_affected: 3 }]
        });
        expect(deleteMany).toHaveBeenCalledWith({ where });
        expect(deleteRecords).toHaveBeenCalledWith({
            where: {
                tenantId: TENANT,
                OR: [
                    { subjectKeyType: 'email_hash', subjectKey: { in: ['h1'] } },
                    { subjectKeyType: 'external_id', subjectKey: { in: [] } },
                    { subjectKeyType: 'participant_id', subjectKey: { in: ['p1'] } },
                    { subjectKeyType: 'invitee_id', subjectKey: { in: ['i1'] } }
                ]
            }
        });
    });

    it('returns them on access', async () => {
        const findMany = jest.fn().mockResolvedValue([{ trackingConsent: 'granted' }]);
        const findRecords = jest.fn().mockResolvedValue([{ purpose: 'program_terms' }]);
        const share = new ConsentRegistryShare({ consent: { findMany }, consentRecord: { findMany: findRecords } } as never);

        await expect(share.answer({ ...REF, type: 'access', subjectKeys: keys })).resolves.toMatchObject({
            data: { consents: [{ trackingConsent: 'granted' }], consentRecords: [{ purpose: 'program_terms' }] }
        });
    });
});

describe('DataSubjectExportStore', () => {
    it('joins the parts, and signs the link only for what is left of the seven days', async () => {
        const s3 = mock<S3Service>();
        s3.downloadAsBuffer.mockResolvedValue(Buffer.from('{"rewards":[]}'));
        s3.getPresignedDownloadUrl.mockResolvedValue('https://signed');
        const context = mock<TenantContextService>();
        context.snapshot.mockReturnValue({});
        context.runWithContext.mockImplementation((_context, work) => work());
        const store = new DataSubjectExportStore(s3, context);

        const key = await store.join(TENANT, { id: 'r1', type: 'access', reference: null }, [{ service: 'reward', exportRef: 'part' }]);

        expect(JSON.parse(s3.upload.mock.calls[0]![1] as string)).toMatchObject({ request_id: 'r1', services: { reward: { rewards: [] } } });
        const sixDaysAgo = new Date(Date.now() - 6 * 86_400_000);
        await expect(store.url(TENANT, key, sixDaysAgo)).resolves.toBe('https://signed');
        expect(s3.getPresignedDownloadUrl.mock.calls[0]![1]!.expiresIn).toBeLessThanOrEqual(86_400);
        await expect(store.url(TENANT, key, new Date(Date.now() - 8 * 86_400_000))).resolves.toBeNull();
    });
});
