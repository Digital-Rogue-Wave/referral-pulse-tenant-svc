import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { Client, Connection, WorkflowExecutionAlreadyStartedError } from '@temporalio/client';

import { PrivilegedDatabaseService } from '@app/database/privileged-database.service';

import type { AllConfigType } from '@config/config.type';

import { DATA_SUBJECT_SERVICE_NAMES } from './data-subject-request.runner';
import type { DataSubjectRequestWorkflowInput } from './temporal/data-subject-request.contract';

/** A request submitted close to its deadline, or past it, still gets this long to be answered. */
const MIN_TIME_TO_ANSWER_MS = 7 * 86_400_000;

export interface StartableRequest {
    id: string;
    tenantId: string;
    deadline: Date;
}

/** Starts the Temporal workflow of a request, once: its id is the request's. */
@Injectable()
export class DataSubjectRequestStarter implements OnModuleDestroy {
    private client: Client | null = null;

    constructor(
        private readonly configService: ConfigService<AllConfigType>,
        private readonly prisma: PrivilegedDatabaseService
    ) {}

    async start(request: StartableRequest): Promise<void> {
        const workflowId = `data-subject-request-${request.id}`;
        const input: DataSubjectRequestWorkflowInput = {
            requestId: request.id,
            tenantId: request.tenantId,
            services: DATA_SUBJECT_SERVICE_NAMES,
            timeToAnswerMs: Math.max(request.deadline.getTime() - Date.now(), MIN_TIME_TO_ANSWER_MS)
        };
        let runId: string | null = null;
        try {
            const handle = await this.temporal().workflow.start('dataSubjectRequestWorkflow', {
                workflowId,
                taskQueue: this.configService.getOrThrow('temporal.taskQueue', { infer: true }),
                workflowIdReusePolicy: 'REJECT_DUPLICATE',
                args: [input]
            });
            runId = handle.firstExecutionRunId;
        } catch (error) {
            // Started by an attempt that could not store the id: only the id is missing.
            if (!(error instanceof WorkflowExecutionAlreadyStartedError)) {
                throw error;
            }
        }
        await this.prisma.dataSubjectRequest.update({
            where: { id: request.id },
            data: { temporalWorkflowId: workflowId, ...(runId ? { temporalRunId: runId } : {}) }
        });
    }

    async onModuleDestroy(): Promise<void> {
        await this.client?.connection.close();
    }

    /** Connected on first use: this service answers sign-ins and API-key checks whether or not Temporal is up. */
    private temporal(): Client {
        this.client ??= new Client({
            connection: Connection.lazy({ address: this.configService.getOrThrow('temporal.address', { infer: true }) }),
            namespace: this.configService.getOrThrow('temporal.namespace', { infer: true })
        });
        return this.client;
    }
}
