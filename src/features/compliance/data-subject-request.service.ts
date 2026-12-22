import { createHmac } from 'node:crypto';

import { HttpStatus, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Prisma } from '@prisma-gen/generated/client';

import { DatabaseService } from '@app/database/database.service';
import { TransactionEventEmitterService } from '@common/events/transaction-event-emitter.service';
import { BaseException } from '@common/exceptions/base.exceptions';
import { hashEmail } from '@common/helper/hashing';
import { cursorPage, type CursorPage, type ListQueryDto } from '@common/http-contract/cursor-page';
import { AppLoggerService } from '@common/logging/app-logger.service';
import { TenantAwareService } from '@common/tenant-aware/tenant-aware.service';
import {
    type CreateDataSubjectRequestDto,
    DATA_SUBJECT_REQUESTED,
    type DataSubjectDto,
    DataSubjectRequestedEvent,
    type DataSubjectRequestProps,
    type DataSubjectRequestResponse,
    DataSubjectRequestStatus,
    deadlineOf,
    type SubjectKeys,
    toDataSubjectRequestResponse
} from '@domains/compliance';

import type { AllConfigType } from '@config/config.type';

import { DataSubjectExportStore } from './data-subject-export.store';
import { DataSubjectRequestStarter } from './data-subject-request.starter';
import { EXPECTED_RECEIPTS } from './data-subject-services';

/** A client's clock may run this far ahead of ours. */
const CLOCK_SKEW_MS = 5 * 60_000;
const WITH_RECEIPTS = { receipts: { orderBy: [{ service: 'asc' }, { store: 'asc' }] } } satisfies Prisma.DataSubjectRequestInclude;

/**
 * v5.7 API §3.15, the register of data-subject requests. The Owner submits one, a Temporal workflow executes it, and the
 * request with its receipts stays as the client's proof. The person's email is hashed on arrival and never stored.
 */
@Injectable()
export class DataSubjectRequestService {
    constructor(
        private readonly prisma: DatabaseService,
        private readonly tenantAware: TenantAwareService,
        private readonly txEventEmitter: TransactionEventEmitterService,
        private readonly starter: DataSubjectRequestStarter,
        private readonly exports: DataSubjectExportStore,
        private readonly configService: ConfigService<AllConfigType>,
        private readonly logger: AppLoggerService
    ) {
        this.logger.setContext(DataSubjectRequestService.name);
    }

    async create(dto: CreateDataSubjectRequestDto, actorUserId: string): Promise<DataSubjectRequestResponse> {
        const tenantId = this.tenantAware.getRequiredTenantId();
        const subjectKeys = this.keysOf(dto.subject);
        if (Object.keys(subjectKeys).length === 0) {
            throw invalid('subject', 'subject needs an email, an external_id or a participant_id');
        }
        const requestedAt = dto.requestedAt ?? new Date();
        if (requestedAt.getTime() > Date.now() + CLOCK_SKEW_MS) {
            throw invalid('requested_at', 'requested_at must not be in the future');
        }

        const row = await this.prisma.$transaction(async (tx) => {
            const created = await tx.dataSubjectRequest.create({
                data: {
                    tenantId,
                    type: dto.type,
                    subjectKeys: subjectKeys as Prisma.InputJsonObject,
                    status: DataSubjectRequestStatus.IN_PROGRESS,
                    requestedAt,
                    deadline: deadlineOf(requestedAt),
                    submittedBy: actorUserId,
                    clientReference: dto.reference ?? null
                }
            });
            this.txEventEmitter.emitAfterCommit(
                DATA_SUBJECT_REQUESTED,
                new DataSubjectRequestedEvent(
                    created.id,
                    tenantId,
                    { type: created.type, subjectKeys, requestedAt, deadline: created.deadline, submittedBy: actorUserId },
                    actorUserId
                )
            );
            return created;
        });

        try {
            await this.starter.start(row);
        } catch (error) {
            // The request is on file: the sweeper starts it once Temporal answers.
            this.logger.error('A data-subject request waits for Temporal', error instanceof Error ? error.stack : undefined, { requestId: row.id });
        }
        return this.toResponse({ ...row, receipts: [] });
    }

    async list(query: ListQueryDto): Promise<CursorPage<DataSubjectRequestResponse>> {
        const rows = { findMany: (args: object) => this.prisma.dataSubjectRequest.findMany({ ...args, include: WITH_RECEIPTS }) };
        const page = await cursorPage(rows, this.tenantAware.withTenantFilter({}), query, (row) => this.toResponse(row));
        return { ...page, data: await Promise.all(page.data) };
    }

    async findOne(id: string): Promise<DataSubjectRequestResponse> {
        const row = await this.prisma.dataSubjectRequest.findFirst({ where: this.tenantAware.withTenantFilter({ id }), include: WITH_RECEIPTS });
        if (!row) {
            throw new BaseException('not_found', `Data-subject request not found: ${id}`, HttpStatus.NOT_FOUND);
        }
        return this.toResponse(row);
    }

    private async toResponse(row: DataSubjectRequestProps): Promise<DataSubjectRequestResponse> {
        const exportUrl = row.exportRef && row.completedAt ? await this.exports.url(row.tenantId, row.exportRef, row.completedAt) : null;
        return toDataSubjectRequestResponse(row, EXPECTED_RECEIPTS, exportUrl);
    }

    private keysOf(subject: DataSubjectDto): SubjectKeys {
        return {
            ...(subject.email ? { email_hashes: [hashEmail(subject.email), this.keyedHash(subject.email)] } : {}),
            ...(subject.externalId ? { external_ids: [subject.externalId] } : {}),
            ...(subject.participantId ? { participant_ids: [subject.participantId] } : {})
        };
    }

    /** The form invitations, claims and consent signals carry (Event Model §4.2). */
    private keyedHash(email: string): string {
        const key = Buffer.from(this.configService.getOrThrow('compliance.emailHashKey', { infer: true }), 'hex');
        return createHmac('sha256', key).update(email.trim().toLowerCase()).digest('hex');
    }
}

const invalid = (field: string, message: string): BaseException => new BaseException('validation_failed', message, HttpStatus.BAD_REQUEST, field);
