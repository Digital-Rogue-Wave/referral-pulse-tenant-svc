import { Module } from '@nestjs/common';
import { TenantSettingsController } from './aware/tenant-settings.controller';
import { TenantRecordController } from './aware/tenant-record.controller';

// Modules
import { FilesModule } from '../files/files.module';
import { HttpModule } from '@common/http/http.module';
import { TenantSettingModule } from '@app/features/tenant-setting/tenant-setting.module';
import { DnsModule } from '../dns/dns.module';

// Controllers
import { AwareTenantController } from './aware/aware-tenant.controller';
import { AgnosticTenantController } from './agnostic/agnostic-tenant.controller';
import { AdminTenantController } from './agnostic/admin-tenant.controller';
import { PlatformTenantController } from './agnostic/platform-tenant.controller';
import { SignupController } from './agnostic/signup.controller';
import { SignupService } from './signup.service';
import { InternalWidgetSecretController } from './internal-widget-secret.controller';

// Services
import { TenantService } from './tenant.service';
import { AdminTenantService } from './admin-tenant.service';
import { WidgetSecretService } from './widget-secret.service';
import { WidgetSecretVault } from './widget-secret.vault';
import { ProviderSecretCipher } from '../connection/provider-secret.cipher';
import { TenantStatsService } from './aware/tenant-stats.service';

// Listeners
import { TenantListener } from './listeners/tenant.listener';
import { UsersModule } from '../users/users.module';
import { InvitationModule } from '../invitation/invitation.module';
import { PlanLimitModule } from '../billing/plan-limit.module';

// Processors
import { TenantUnlockProcessor } from './processors/tenant-unlock.processor';

@Module({
    imports: [
        // Core Modules
        FilesModule,
        HttpModule,
        TenantSettingModule,
        DnsModule,
        UsersModule,
        InvitationModule,
        PlanLimitModule

        // BullJobsModule is @Global() - no need to import
    ],
    controllers: [
        AwareTenantController,
        AgnosticTenantController,
        AdminTenantController,
        PlatformTenantController,
        SignupController,
        InternalWidgetSecretController,
        TenantSettingsController,
        TenantRecordController
    ],
    providers: [
        // Core Services
        TenantService,
        AdminTenantService,
        SignupService,
        WidgetSecretService,
        WidgetSecretVault,
        ProviderSecretCipher,
        TenantStatsService,

        // Listeners
        TenantListener,

        // Background Processors
        TenantUnlockProcessor
    ],
    exports: [TenantService, TenantStatsService, DnsModule]
})
export class TenantModule {}
