import { HttpStatus, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { DatabaseService } from '@app/database/database.service';
import { PrivilegedDatabaseService } from '@app/database/privileged-database.service';
import type { IAuthenticatedUser } from '@app/types';
import { ALL_PERMISSIONS } from '@common/auth/authz/permission-catalog';
import { RecentAuthenticationService } from '@common/auth/recent-authentication.service';
import { TransactionEventEmitterService } from '@common/events/transaction-event-emitter.service';
import { BaseException } from '@common/exceptions/base.exceptions';
import { TenantContextService } from '@common/tenant-aware/tenant-context.service';
import type { AllConfigType } from '@config/config.type';
import { PlatformAccessGrantedEvent, TenantEvents } from '@domains/tenant/events/tenant.events';
import { TenantStatus } from '@domains/tenant/tenant.types';

import { InternalTokenService, IssuedToken } from './internal-token.service';

/** Mints the token with which a Super Admin opens one tenant's dashboard (v5.5 US1.2.13). */
@Injectable()
export class PlatformAccessService {
    constructor(
        private readonly prisma: DatabaseService,
        private readonly privileged: PrivilegedDatabaseService,
        private readonly tenantContext: TenantContextService,
        private readonly authentication: RecentAuthenticationService,
        private readonly internalTokens: InternalTokenService,
        private readonly txEventEmitter: TransactionEventEmitterService,
        private readonly config: ConfigService<AllConfigType>
    ) {}

    async grant(tenantId: string, superAdmin: IAuthenticatedUser): Promise<IssuedToken> {
        const identityId = superAdmin.identityId!;
        await this.assertStrongSignIn(superAdmin);
        await this.assertTenantOpen(tenantId);

        const issued = this.internalTokens.issuePlatformAccess(`staff:${identityId}`, {
            tenant_id: tenantId,
            identity_id: identityId,
            source: 'platform',
            actor: `super_admin:${identityId}`,
            perms: [...ALL_PERMISSIONS]
        });
        await this.announce(tenantId, identityId, issued.expiresAt);
        return issued;
    }

    private async assertStrongSignIn(superAdmin: IAuthenticatedUser): Promise<void> {
        const session = await this.authentication.newestSessionOf(superAdmin);
        const required = this.config.getOrThrow('auth.platformSignInAal', { infer: true });
        // `aal1` and `aal2` compare as text.
        if (!session || session.aal < required) {
            throw new BaseException('authorization_error', 'Sign in with your second factor to open a tenant', HttpStatus.FORBIDDEN);
        }
    }

    private async assertTenantOpen(tenantId: string): Promise<void> {
        const tenant = await this.privileged.tenant.findUnique({ where: { id: tenantId }, select: { status: true, deletedAt: true } });
        if (!tenant) {
            throw new BaseException('not_found', `Tenant not found: ${tenantId}`, HttpStatus.NOT_FOUND);
        }
        if (tenant.deletedAt || tenant.status === TenantStatus.CLOSED) {
            throw new BaseException('state_conflict', 'This tenant is closed', HttpStatus.CONFLICT);
        }
    }

    private announce(tenantId: string, identityId: string, expiresAt: Date): Promise<void> {
        return this.tenantContext.runWithContext({ ...this.tenantContext.snapshot(), tenantId }, () =>
            this.prisma.$transaction(async () => {
                this.txEventEmitter.emitAfterCommit(
                    TenantEvents.PLATFORM_ACCESS_GRANTED,
                    new PlatformAccessGrantedEvent(tenantId, tenantId, identityId, expiresAt, new Date(), `staff:${identityId}`)
                );
            })
        );
    }
}
