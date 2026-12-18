import { HttpStatus } from '@nestjs/common';
import type { ExecutionContext } from '@nestjs/common';
import { mock } from 'jest-mock-extended';

import type { PrivilegedDatabaseService } from '@app/database/privileged-database.service';
import type { IAuthenticatedUser } from '@app/types';
import type { BaseException } from '@common/exceptions/base.exceptions';
import type { AppLoggerService } from '@common/logging/app-logger.service';

import type { KratosService } from './kratos.service';
import { RecentAuthenticationGuard } from './recent-authentication.guard';
import { RecentAuthenticationService } from './recent-authentication.service';

const MINUTE = 60_000;

describe('Re-authentication for money configuration (v5.5 US1.2.8)', () => {
    const owner: IAuthenticatedUser = { userId: 'u1', tenantId: 't1', source: 'dashboard' };
    let kratos: ReturnType<typeof mock<KratosService>>;
    let findFirst: jest.Mock;
    let guard: RecentAuthenticationGuard;

    const contextOf = (user?: IAuthenticatedUser): ExecutionContext =>
        ({ switchToHttp: () => ({ getRequest: () => ({ user }) }) }) as unknown as ExecutionContext;
    const signedIn = (minutesAgo: number): void => {
        kratos.newestSession.mockResolvedValue({ authenticatedAt: new Date(Date.now() - minutesAgo * MINUTE), aal: 'aal1' });
    };
    const refusal = async (user?: IAuthenticatedUser): Promise<[string, number]> => {
        const error = (await guard.canActivate(contextOf(user)).catch((e: unknown) => e)) as BaseException;
        return [error.code, error.getStatus()];
    };

    beforeEach(() => {
        kratos = mock<KratosService>();
        findFirst = jest.fn().mockResolvedValue({ kratosIdentityId: 'kratos-1' });
        const service = new RecentAuthenticationService(
            { user: { findFirst } } as unknown as PrivilegedDatabaseService,
            kratos,
            mock<AppLoggerService>()
        );
        guard = new RecentAuthenticationGuard(service);
    });

    it('lets a session authenticated four minutes ago through', async () => {
        signedIn(4);
        await expect(guard.canActivate(contextOf(owner))).resolves.toBe(true);
        expect(kratos.newestSession).toHaveBeenCalledWith('kratos-1');
    });

    it('refuses a session authenticated six minutes ago with 401 reauthentication_required', async () => {
        signedIn(6);
        expect(await refusal(owner)).toEqual(['reauthentication_required', HttpStatus.UNAUTHORIZED]);
    });

    it('refuses an identity with no active session, and a caller with no identity', async () => {
        kratos.newestSession.mockResolvedValue(null);
        expect(await refusal(owner)).toEqual(['reauthentication_required', HttpStatus.UNAUTHORIZED]);
        expect(await refusal(undefined)).toEqual(['reauthentication_required', HttpStatus.UNAUTHORIZED]);
    });

    it('holds a Super Admin to the same rule, on the staff identity of the token', async () => {
        signedIn(6);
        const superAdmin: IAuthenticatedUser = { userId: '', tenantId: 't1', identityId: 'staff-1', source: 'super_admin' };
        expect(await refusal(superAdmin)).toEqual(['reauthentication_required', HttpStatus.UNAUTHORIZED]);
        expect(kratos.newestSession).toHaveBeenCalledWith('staff-1');
        expect(findFirst).not.toHaveBeenCalled();
    });

    it('refuses with 503 when Kratos cannot be asked', async () => {
        kratos.newestSession.mockRejectedValue(new Error('ECONNREFUSED'));
        expect(await refusal(owner)).toEqual(['service_unavailable', HttpStatus.SERVICE_UNAVAILABLE]);
    });
});
