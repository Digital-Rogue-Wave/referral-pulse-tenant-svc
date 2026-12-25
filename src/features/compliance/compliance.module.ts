import { Module } from '@nestjs/common';

import { PlanStateModule } from '@app/features/billing/plan-state.module';
import { ApiKeyModule } from '@app/features/api-key/api-key.module';
import { ServiceTokenProvider } from '@common/clients/service-token.provider';

import { ConsentConsumer } from './consent.consumer';
import { ConsentRecordService } from './consent-record.service';
import { ConsentService } from './consent.service';
import { ConsentRegistryShare } from './consent-registry.share';
import { DataSubjectClient } from './data-subject.client';
import { DataSubjectExportStore } from './data-subject-export.store';
import { DataSubjectRequestController } from './data-subject-request.controller';
import { DataSubjectRequestRunner } from './data-subject-request.runner';
import { DataSubjectRequestService } from './data-subject-request.service';
import { DataSubjectRequestStarter } from './data-subject-request.starter';
import { DataSubjectRequestSweeper } from './data-subject-request.sweeper';
import { DataSubjectRequestTemporalWorker } from './temporal/data-subject-request.temporal-worker';

/** Compliance (Product R-CPL-01, this service is its one owner): the consent registry and the data-subject requests. */
@Module({
    imports: [PlanStateModule, ApiKeyModule],
    controllers: [DataSubjectRequestController],
    providers: [
        ConsentService,
        ConsentRecordService,
        ConsentConsumer,
        ServiceTokenProvider,
        DataSubjectRequestService,
        DataSubjectRequestStarter,
        DataSubjectRequestSweeper,
        DataSubjectRequestTemporalWorker,
        DataSubjectRequestRunner,
        DataSubjectClient,
        DataSubjectExportStore,
        ConsentRegistryShare
    ]
})
export class ComplianceModule {}
