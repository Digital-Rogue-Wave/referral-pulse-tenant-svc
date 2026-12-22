import { Injectable } from '@nestjs/common';
import type { Prisma } from '@prisma-gen/generated/client';

import { PrivilegedDatabaseService } from '@app/database/privileged-database.service';
import { TransactionEventEmitterService } from '@common/events/transaction-event-emitter.service';
import { AppLoggerService } from '@common/logging/app-logger.service';
import {
    DataSubjectCompletedEvent,
    type DataSubjectReceiptProps,
    DataSubjectReceiptEvent,
    type DataSubjectRequestProps,
    DataSubjectRequestStatus,
    DataSubjectRequestType,
    type ReceiptFacts,
    ReceiptStatus,
    type SubjectKeys
} from '@domains/compliance';

import { ConsentRegistryShare } from './consent-registry.share';
import { DataSubjectExportStore } from './data-subject-export.store';
import { DATA_SUBJECT_SERVICES, dataSubjectService, EXPECTED_RECEIPTS } from './data-subject-services';
import { type DataSubjectAnswer, DataSubjectClient, type DataSubjectQuestion } from './data-subject.client';

export interface RequestRef {
    requestId: string;
    tenantId: string;
}

type Row = DataSubjectRequestProps & { receipts: DataSubjectReceiptProps[] };
type ReceiptData = Omit<Prisma.DataSubjectRequestReceiptCreateManyInput, 'id' | 'requestId' | 'tenantId' | 'completedAt'>;

/**
 * The steps of a data-subject request (Product R-CPL-02), called by its Temporal workflow. Each one reads what is on file
 * first, so a retried or replayed step changes nothing: a service that has its receipts is not asked again.
 */
@Injectable()
export class DataSubjectRequestRunner {
    constructor(
        private readonly prisma: PrivilegedDatabaseService,
        private readonly client: DataSubjectClient,
        private readonly consents: ConsentRegistryShare,
        private readonly exports: DataSubjectExportStore,
        private readonly txEventEmitter: TransactionEventEmitterService,
        private readonly logger: AppLoggerService
    ) {
        this.logger.setContext(DataSubjectRequestRunner.name);
    }

    /** Every id the person is known under, stored before any service erases what links them. */
    async resolve(ref: RequestRef): Promise<void> {
        const row = await this.load(ref);
        const submitted = row.subjectKeys as SubjectKeys;
        const resolved = await this.client.resolve(questionOf(row));
        await this.prisma.dataSubjectRequest.update({
            where: { id: row.id },
            data: { subjectKeys: mergeKeys(submitted, resolved) as Prisma.InputJsonObject }
        });
    }

    async ask(ref: RequestRef, serviceName: string): Promise<void> {
        const row = await this.load(ref);
        if (row.status !== (DataSubjectRequestStatus.IN_PROGRESS as string) || row.receipts.some(({ service }) => service === serviceName)) {
            return;
        }
        const service = dataSubjectService(serviceName);
        const question = questionOf(row);
        const answer = service.configKey ? await this.client.ask(service, question) : await this.consents.answer(question);
        const exportRef = answer.data ? await this.exports.savePart(row.tenantId, row.id, serviceName, answer.data) : null;
        await this.record(row, receiptsOf(serviceName, answer, exportRef));
    }

    /** Closes the request once every expected receipt is in. Returns whether there is an export to purge later. */
    async complete(ref: RequestRef): Promise<{ exported: boolean }> {
        const row = await this.load(ref);
        if (row.status !== (DataSubjectRequestStatus.IN_PROGRESS as string)) {
            return { exported: row.exportRef !== null };
        }
        const missing = missingReceipts(row);
        if (missing.length > 0) {
            throw new Error(
                `Data-subject request ${row.id} still waits for ${missing.map(({ service, store }) => `${service}/${store}`).join(', ')}`
            );
        }
        const parts = [...new Map(row.receipts.flatMap(({ service, exportRef }) => (exportRef ? [[service, exportRef] as const] : [])))].map(
            ([service, exportRef]) => ({ service, exportRef })
        );
        const exportRef =
            parts.length > 0 ? await this.exports.join(row.tenantId, { id: row.id, type: row.type, reference: row.clientReference }, parts) : null;
        const completedAt = new Date();
        const exportUrl = exportRef ? await this.exports.url(row.tenantId, exportRef, completedAt) : null;
        await this.prisma.$transaction(async (tx) => {
            await tx.dataSubjectRequest.update({
                where: { id: row.id },
                data: { status: DataSubjectRequestStatus.COMPLETED, completedAt, exportRef }
            });
            const event = new DataSubjectCompletedEvent(row.id, row.tenantId, typeOf(row), {
                receipts: row.receipts.map(toFacts),
                completedAt,
                exportUrl
            });
            this.txEventEmitter.emitAfterCommit(event.eventType, event);
        });
        this.logger.log('Data-subject request completed', { requestId: row.id, type: row.type, receipts: row.receipts.length });
        return { exported: exportRef !== null };
    }

    /** The time is up: what is still missing is recorded as failed, for the client and for the on-call. */
    async fail(ref: RequestRef): Promise<void> {
        const row = await this.load(ref);
        if (row.status !== (DataSubjectRequestStatus.IN_PROGRESS as string)) {
            return;
        }
        const missing = missingReceipts(row);
        await this.record(
            row,
            missing.map(({ service, store }) => ({ service, store, status: ReceiptStatus.FAILED })),
            { status: DataSubjectRequestStatus.FAILED }
        );
        this.logger.error('A data-subject request missed its legal deadline', undefined, {
            requestId: row.id,
            tenantId: row.tenantId,
            type: row.type,
            deadline: row.deadline,
            unanswered: missing.map(({ service }) => service)
        });
    }

    /** Deletes the export and its parts once their 7 days are over. */
    async purgeExport(ref: RequestRef): Promise<void> {
        const row = await this.load(ref);
        const refs = [row.exportRef, ...row.receipts.map(({ exportRef }) => exportRef)].filter((key): key is string => key !== null);
        await this.exports.purge(row.tenantId, [...new Set(refs)]);
        await this.prisma.dataSubjectRequest.update({ where: { id: row.id }, data: { exportRef: null } });
    }

    /** One service's receipts and their events are one commit, so a service is either answered or asked again. */
    private async record(row: Row, receipts: ReceiptData[], request?: { status: DataSubjectRequestStatus }): Promise<void> {
        const completedAt = new Date();
        await this.prisma.$transaction(async (tx) => {
            await tx.dataSubjectRequestReceipt.createMany({
                data: receipts.map((receipt) => ({ ...receipt, requestId: row.id, tenantId: row.tenantId, completedAt }))
            });
            if (request) {
                await tx.dataSubjectRequest.update({ where: { id: row.id }, data: request });
            }
            for (const receipt of receipts) {
                const event = new DataSubjectReceiptEvent(
                    row.id,
                    row.tenantId,
                    typeOf(row),
                    toFacts({ technique: null, recordsAffected: null, exportRef: null, ...receipt, completedAt } as DataSubjectReceiptProps)
                );
                this.txEventEmitter.emitAfterCommit(event.eventType, event);
            }
        });
    }

    private async load({ requestId, tenantId }: RequestRef): Promise<Row> {
        const row = await this.prisma.dataSubjectRequest.findFirst({
            where: { id: requestId, tenantId },
            include: { receipts: { orderBy: [{ service: 'asc' }, { store: 'asc' }] } }
        });
        if (!row) {
            throw new Error(`Data-subject request not found: ${requestId}`);
        }
        return row;
    }
}

const typeOf = (row: Row): DataSubjectRequestType => row.type as DataSubjectRequestType;

const questionOf = (row: Row): DataSubjectQuestion => ({
    requestId: row.id,
    tenantId: row.tenantId,
    type: row.type,
    subjectKeys: row.subjectKeys as SubjectKeys
});

const missingReceipts = (row: Row) =>
    EXPECTED_RECEIPTS.filter(({ service, store }) => !row.receipts.some((receipt) => receipt.service === service && receipt.store === store));

const receiptsOf = (service: string, answer: DataSubjectAnswer, exportRef: string | null): ReceiptData[] =>
    answer.receipts.map((receipt) => ({
        service,
        store: receipt.store,
        status: receipt.status,
        technique: receipt.technique ?? null,
        recordsAffected: receipt.records_affected,
        // Only a store that gave data has a file; the others of the same service answered `no_data_found`.
        exportRef: receipt.status === 'completed' ? exportRef : null,
        details: { retained: answer.retained },
        retainedUnderObligation: answer.retained.length > 0
    }));

const toFacts = (receipt: DataSubjectReceiptProps): ReceiptFacts => ({
    service: receipt.service,
    store: receipt.store,
    status: receipt.status,
    technique: receipt.technique,
    records_affected: receipt.recordsAffected,
    completed_at: receipt.completedAt.toISOString(),
    export_ref: receipt.exportRef
});

const KEY_NAMES = ['email_hashes', 'external_ids', 'participant_ids', 'invitee_ids', 'visitor_ids'] as const satisfies ReadonlyArray<
    keyof SubjectKeys
>;

export function mergeKeys(...all: SubjectKeys[]): SubjectKeys {
    const merged = KEY_NAMES.map((name) => [name, [...new Set(all.flatMap((keys) => keys[name] ?? []))]] as const);
    return Object.fromEntries(merged.filter(([, values]) => values.length > 0));
}

/** The services the workflow asks, by name: the list is its input, so a later addition never changes a running one. */
export const DATA_SUBJECT_SERVICE_NAMES = DATA_SUBJECT_SERVICES.map(({ name }) => name);
