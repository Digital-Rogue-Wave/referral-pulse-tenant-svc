import { Module } from '@nestjs/common';

import { SessionModule } from '@app/features/session/session.module';

import { ApiKeyModule } from '@app/features/api-key/api-key.module';
import { AuditLogModule } from '@app/features/audit-log/audit-log.module';

import { CredentialResolverService } from './credential-resolver.service';
import { ExchangeCacheListener } from './exchange-cache.listener';
import { IdentityGatewayController } from './identity-gateway.controller';
import { InternalTokenService } from './internal-token.service';
import { PlatformAccessController } from './platform-access.controller';
import { PlatformAccessService } from './platform-access.service';
import { TokenExchangeCallerGuard } from './token-exchange-caller.guard';

/**
 * Credential exchange for the gateway (Architecture §13.1): API keys and Hydra user tokens in,
 * internal JWT out, plus the JWKS that verifies it.
 */
@Module({
    imports: [ApiKeyModule, AuditLogModule, SessionModule],
    controllers: [IdentityGatewayController, PlatformAccessController],
    providers: [CredentialResolverService, InternalTokenService, PlatformAccessService, TokenExchangeCallerGuard, ExchangeCacheListener]
})
export class IdentityGatewayModule {}
