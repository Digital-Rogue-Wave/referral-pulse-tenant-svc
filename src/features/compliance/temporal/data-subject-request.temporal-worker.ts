import { Injectable, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { NativeConnection, Worker } from '@temporalio/worker';

import { AppLoggerService } from '@common/logging/app-logger.service';
import { TenantContextService } from '@common/tenant-aware/tenant-context.service';

import type { AllConfigType } from '@config/config.type';

import { DataSubjectRequestRunner, type RequestRef } from '../data-subject-request.runner';
import type { DataSubjectRequestActivities } from './data-subject-request.contract';

/** Pause before reconnecting when Temporal is unreachable or the worker stopped on an error. */
const RECONNECT_MS = 30_000;

/** Runs the data-subject workflow and its activities. Worker pods only (`APP_MODE=worker`). */
@Injectable()
export class DataSubjectRequestTemporalWorker implements OnApplicationBootstrap, OnModuleDestroy {
    private worker: Worker | null = null;
    private stopping = false;
    private wake: (() => void) | null = null;

    constructor(
        private readonly configService: ConfigService<AllConfigType>,
        private readonly runner: DataSubjectRequestRunner,
        private readonly tenantContext: TenantContextService,
        private readonly logger: AppLoggerService
    ) {
        this.logger.setContext(DataSubjectRequestTemporalWorker.name);
    }

    onApplicationBootstrap(): void {
        if (this.configService.getOrThrow('app.isWorker', { infer: true })) {
            void this.keepRunning();
        }
    }

    onModuleDestroy(): void {
        this.stopping = true;
        this.wake?.();
        // The SDK drains the worker itself on SIGTERM; shutdown() throws in any other state than RUNNING.
        if (this.worker?.getState() === 'RUNNING') {
            this.worker.shutdown();
        }
    }

    private async keepRunning(): Promise<void> {
        while (!this.stopping) {
            try {
                await this.run();
            } catch (error) {
                this.logger.error('The Temporal worker stopped', error instanceof Error ? error.stack : undefined);
            }
            if (!this.stopping) {
                await new Promise<void>((resolve) => {
                    this.wake = resolve;
                    setTimeout(resolve, RECONNECT_MS);
                });
            }
        }
    }

    private async run(): Promise<void> {
        const { address, namespace, taskQueue } = this.configService.getOrThrow('temporal', { infer: true });
        const connection = await NativeConnection.connect({ address });
        try {
            this.worker = await Worker.create({
                connection,
                namespace,
                taskQueue,
                workflowsPath: require.resolve('./data-subject-request.workflow'),
                activities: this.activities()
            });
            this.logger.log('Temporal worker started', { taskQueue });
            await this.worker.run();
        } finally {
            this.worker = null;
            await connection.close();
        }
    }

    private activities(): DataSubjectRequestActivities {
        const inTenant = <T>(ref: RequestRef, work: () => Promise<T>): Promise<T> =>
            this.tenantContext.runWithContext({ tenantId: ref.tenantId, requestId: ref.requestId }, work);
        return {
            resolveSubject: (ref) => inTenant(ref, () => this.runner.resolve(ref)),
            askService: (ref, service) => inTenant(ref, () => this.runner.ask(ref, service)),
            completeRequest: (ref) => inTenant(ref, () => this.runner.complete(ref)),
            failRequest: (ref) => inTenant(ref, () => this.runner.fail(ref)),
            purgeExport: (ref) => inTenant(ref, () => this.runner.purgeExport(ref))
        };
    }
}
