import { HttpStatus, Injectable } from '@nestjs/common';

import { PrivilegedDatabaseService } from '@app/database/privileged-database.service';
import type { IAuthenticatedUser } from '@app/types';
import { BaseException } from '@common/exceptions/base.exceptions';
import { AppLoggerService } from '@common/logging/app-logger.service';

import { KratosService, type KratosSession } from './kratos.service';

/** v5.5 API §2: a money-configuration call needs a session authenticated in the last five minutes. */
export const RECENT_AUTHENTICATION_MS = 5 * 60 * 1000;

/**
 * v5.5 API §2 Re-authentication (US1.2.8). The dashboard runs a Kratos login flow with `refresh=true` and repeats the
 * call; here the identity's latest sign-in is compared with the clock. The access token names no Kratos session, so it
 * is the newest active session of the identity, not necessarily the one behind the call. Kratos unreachable refuses.
 */
@Injectable()
export class RecentAuthenticationService {
    constructor(
        private readonly privileged: PrivilegedDatabaseService,
        private readonly kratos: KratosService,
        private readonly logger: AppLoggerService
    ) {
        this.logger.setContext(RecentAuthenticationService.name);
    }

    /** 401 `reauthentication_required` unless the caller signed in within the last five minutes, Super Admins included. */
    async assertRecent(user: IAuthenticatedUser | undefined): Promise<void> {
        const session = await this.newestSessionOf(user);
        if (!session || Date.now() - session.authenticatedAt.getTime() > RECENT_AUTHENTICATION_MS) {
            throw new BaseException('reauthentication_required', 'Sign in again to make this change', HttpStatus.UNAUTHORIZED);
        }
    }

    async newestSessionOf(user: IAuthenticatedUser | undefined): Promise<KratosSession | null> {
        const identityId = await this.identityOf(user);
        if (!identityId) {
            return null;
        }
        try {
            return await this.kratos.newestSession(identityId);
        } catch (error) {
            this.logger.error('Could not read the sessions of an identity', undefined, {
                reason: error instanceof Error ? error.message : 'unknown'
            });
            throw new BaseException('service_unavailable', 'Your sign-in could not be checked; try again', HttpStatus.SERVICE_UNAVAILABLE);
        }
    }

    private async identityOf(user: IAuthenticatedUser | undefined): Promise<string | null> {
        if (!user) {
            return null;
        }
        if (user.source === 'platform' || user.source === 'super_admin') {
            // A Super Admin is no user of any tenant: the token names the staff identity.
            return user.identityId ?? null;
        }
        // Privileged read with the tenant named: guards run before the request's tenant context is bound.
        const record = await this.privileged.user.findFirst({
            where: { id: user.userId, tenantId: user.tenantId, deletedAt: null },
            select: { kratosIdentityId: true }
        });
        return record?.kratosIdentityId ?? null;
    }
}
