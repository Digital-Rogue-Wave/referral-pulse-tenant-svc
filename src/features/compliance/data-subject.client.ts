import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { z } from 'zod';

import { ServiceTokenProvider } from '@common/clients/service-token.provider';
import { HttpClientService } from '@common/http/http-client.service';
import { ERASURE_TECHNIQUES, RECEIPT_STORES, type SubjectKeys } from '@domains/compliance';

import type { AllConfigType } from '@config/config.type';

import { DATA_SUBJECT_PATH, dataSubjectService, type DataSubjectService } from './data-subject-services';

/** A ClickHouse mutation or a full export takes longer than an ordinary internal read. */
const ANSWER_TIMEOUT_MS = 60_000;

const answerSchema = z.object({
    receipts: z
        .array(
            z.object({
                store: z.enum(RECEIPT_STORES),
                status: z.enum(['completed', 'no_data_found']),
                technique: z.enum(ERASURE_TECHNIQUES).nullish(),
                records_affected: z.number().int().nonnegative()
            })
        )
        .min(1),
    /** What the service kept and on which basis: the client must tell the subject (R-CPL-02). */
    retained: z.array(z.string()).default([]),
    /** Access and portability: the subject's data, as the service holds it. */
    data: z.record(z.string(), z.unknown()).nullish()
});

export type DataSubjectAnswer = z.infer<typeof answerSchema>;

const idList = z.array(z.string()).optional();
const resolvedSchema = z.object({
    subject_keys: z.object({
        email_hashes: idList,
        external_ids: idList,
        participant_ids: idList,
        invitee_ids: idList,
        visitor_ids: idList
    })
});

export interface DataSubjectQuestion {
    requestId: string;
    tenantId: string;
    type: string;
    subjectKeys: SubjectKeys;
}

/** Asks one service for its share of a data-subject request. Every failure throws: the workflow retries the question. */
@Injectable()
export class DataSubjectClient {
    constructor(
        private readonly http: HttpClientService,
        private readonly tokens: ServiceTokenProvider,
        private readonly configService: ConfigService<AllConfigType>
    ) {}

    async ask(service: DataSubjectService, question: DataSubjectQuestion): Promise<DataSubjectAnswer> {
        const answer = answerSchema.parse(await this.post(service, DATA_SUBJECT_PATH, question));
        const missing = service.stores.filter((store) => !answer.receipts.some((receipt) => receipt.store === store));
        if (missing.length > 0) {
            throw new Error(`${service.name} returned no receipt for ${missing.join(', ')}`);
        }
        return answer;
    }

    /** Referral Workflow owns identity: from any key, every id the person is known under in the other services. */
    async resolve(question: DataSubjectQuestion): Promise<SubjectKeys> {
        return resolvedSchema.parse(await this.post(dataSubjectService('referral'), `${DATA_SUBJECT_PATH}/resolve`, question)).subject_keys;
    }

    private async post(service: DataSubjectService, path: string, question: DataSubjectQuestion): Promise<unknown> {
        if (!service.configKey) {
            throw new Error(`${service.name} has no base URL: its share runs in-process`);
        }
        const { url } = this.configService.getOrThrow('services', { infer: true })[service.configKey];
        const response = await this.http.post<unknown>(
            `${url}${path}`,
            { request_id: question.requestId, tenant_id: question.tenantId, type: question.type, subject_keys: question.subjectKeys },
            // Temporal owns the retries: longer, cheaper and visible.
            { headers: { Authorization: await this.tokens.authorization() }, retries: 0, timeout: ANSWER_TIMEOUT_MS }
        );
        return response.data;
    }
}
