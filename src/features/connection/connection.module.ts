import { Module } from '@nestjs/common';

import { NangoClient } from '@common/clients/nango.client';
import { ServiceTokenProvider } from '@common/clients/service-token.provider';

import { ConnectionController } from './connection.controller';
import { ConnectionTester } from './connection-tester';
import { ConnectionService } from './connection.service';
import { ConnectionSourceService } from './connection-source.service';
import { ProviderWebhooks } from './provider-webhooks';
import { CrmListSyncService } from './crm-list-sync.service';
import { InternalConnectionController } from './internal-connection.controller';
import { InternalTrackingKeyController } from './internal-tracking-key.controller';
import { NangoConnections } from './nango-connections';
import { ProviderSecretCipher } from './provider-secret.cipher';

@Module({
    controllers: [ConnectionController, InternalConnectionController, InternalTrackingKeyController],
    providers: [
        ConnectionService,
        ConnectionSourceService,
        ConnectionTester,
        CrmListSyncService,
        NangoClient,
        NangoConnections,
        ProviderSecretCipher,
        ProviderWebhooks,
        ServiceTokenProvider
    ],
    exports: [ConnectionService]
})
export class ConnectionModule {}
