import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import type { Job } from 'bullmq';

import { PrivilegedDatabaseService } from '@app/database/privileged-database.service';
import { DATA_SUBJECT_REQUEST_QUEUE, DATA_SUBJECT_REQUEST_SWEEP_JOB, type IBaseJobData, type IJobResult, type IWorkerConfig } from '@app/types';
import { BaseWorkerService, BullJobsConnectionFactory, BullJobsService } from '@common/bulljobs';
import { DateService } from '@common/helper/date.service';
import { AppLoggerService } from '@common/logging/app-logger.service';
import { MetricsService } from '@common/monitoring/metrics.service';
import { TracingService } from '@common/monitoring/tracing.service';
import { TenantContextService } from '@common/tenant-aware/tenant-context.service';
import { DataSubjectRequestStatus } from '@domains/compliance';

import type { AllConfigType } from '@config/config.type';

import { DataSubjectRequestStarter } from './data-subject-request.starter';

const SWEEP_BATCH = 50;

/** Every ten minutes, starts the requests that have no workflow: Temporal was unreachable when they were submitted. */
@Injectable()
export class DataSubjectRequestSweeper extends BaseWorkerService<IBaseJobData> {
    constructor(
        connectionFactory: BullJobsConnectionFactory,
        configService: ConfigService<AllConfigType>,
        logger: AppLoggerService,
        metricsService: MetricsService,
        tracingService: TracingService,
        tenantContext: TenantContextService,
        dateService: DateService,
        private readonly prisma: PrivilegedDatabaseService,
        private readonly starter: DataSubjectRequestStarter,
        private readonly bullJobs: BullJobsService
    ) {
        super(DATA_SUBJECT_REQUEST_QUEUE, connectionFactory, configService, logger, metricsService, tracingService, tenantContext, dateService);
    }

    override onModuleInit(): void {
        super.onModuleInit();
        if (this.configService.get<boolean>('app.isWorker', { infer: true })) {
            void this.bullJobs.addRepeatingJob(
                DATA_SUBJECT_REQUEST_QUEUE,
                DATA_SUBJECT_REQUEST_SWEEP_JOB,
                { tenantId: 'system' },
                { pattern: '*/10 * * * *' }
            );
        }
    }

    protected override getWorkerConfig(): IWorkerConfig {
        return { concurrency: 1 };
    }

    protected async processJob(_job: Job<IBaseJobData>): Promise<IJobResult> {
        const waiting = await this.prisma.dataSubjectRequest.findMany({
            where: { status: DataSubjectRequestStatus.IN_PROGRESS, temporalWorkflowId: null },
            select: { id: true, tenantId: true, deadline: true },
            orderBy: { deadline: 'asc' },
            take: SWEEP_BATCH
        });
        const failed: string[] = [];
        for (const request of waiting) {
            try {
                await this.starter.start(request);
            } catch (error) {
                failed.push(request.id);
                this.logger.error('A data-subject request could not be started', error instanceof Error ? error.stack : undefined, {
                    requestId: request.id
                });
            }
        }
        return { success: failed.length === 0, data: { started: waiting.length - failed.length, failed } };
    }
}
