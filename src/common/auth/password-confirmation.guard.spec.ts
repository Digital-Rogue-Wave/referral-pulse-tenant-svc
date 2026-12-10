import { HttpStatus } from '@nestjs/common';
import type { ExecutionContext } from '@nestjs/common';
import { mock } from 'jest-mock-extended';

import type { PrivilegedDatabaseService } from '@app/database/privileged-database.service';
import type { IAuthenticatedUser } from '@app/types';
import { BaseException } from '@common/exceptions/base.exceptions';
import type { AppLoggerService } from '@common/logging/app-logger.service';

import type { KratosService } from './kratos.service';
import { PasswordConfirmationGuard } from './password-confirmation.guard';

describe('PasswordConfirmationGuard (v5.3 R-ACT-08)', () => {
    const owner: IAuthenticatedUser = { userId: 'u1', tenantId: 't1', source: 'dashboard' };
    let kratos: ReturnType<typeof mock<KratosService>>;
    let findFirst: jest.Mock;
    let guard: PasswordConfirmationGuard;

    const contextOf = (user: IAuthenticatedUser, body: Record<string, unknown>): ExecutionContext =>
        ({ switchToHttp: () => ({ getRequest: () => ({ user, body }) }) }) as unknown as ExecutionContext;
    const statusOf = (error: unknown): number => (error as BaseException).getStatus();

    beforeEach(() => {
        kratos = mock<KratosService>();
        findFirst = jest.fn().mockResolvedValue({ kratosIdentityId: 'kratos-1' });
        guard = new PasswordConfirmationGuard({ user: { findFirst } } as unknown as PrivilegedDatabaseService, kratos, mock<AppLoggerService>());
    });

    it('lets the change through on the right password, and takes the password out of the body before validation', async () => {
        kratos.verifyPassword.mockResolvedValue(true);
        const body: Record<string, unknown> = { label: 'CI', password: 'right' };

        await expect(guard.canActivate(contextOf(owner, body))).resolves.toBe(true);

        expect(kratos.verifyPassword).toHaveBeenCalledWith('kratos-1', 'right');
        expect(findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'u1', tenantId: 't1', deletedAt: null } }));
        expect(body).toEqual({ label: 'CI' });
    });

    it('answers 400 missing_required_field without a password, and Kratos is not asked', async () => {
        const error = await guard.canActivate(contextOf(owner, { label: 'CI' })).catch((e: unknown) => e);

        expect(statusOf(error)).toBe(HttpStatus.BAD_REQUEST);
        expect((error as BaseException).code).toBe('missing_required_field');
        expect(kratos.verifyPassword).not.toHaveBeenCalled();
    });

    it('answers 401 authentication_error on a wrong password', async () => {
        kratos.verifyPassword.mockResolvedValue(false);

        const error = await guard.canActivate(contextOf(owner, { password: 'wrong' })).catch((e: unknown) => e);

        expect(statusOf(error)).toBe(HttpStatus.UNAUTHORIZED);
        expect((error as BaseException).code).toBe('authentication_error');
    });

    it('answers 401 when the caller has no Kratos identity to confirm against', async () => {
        findFirst.mockResolvedValue(null);

        const error = await guard.canActivate(contextOf(owner, { password: 'right' })).catch((e: unknown) => e);

        expect(statusOf(error)).toBe(HttpStatus.UNAUTHORIZED);
        expect(kratos.verifyPassword).not.toHaveBeenCalled();
    });

    it('lets a Super Admin through without a tenant password', async () => {
        const staff: IAuthenticatedUser = { userId: '', tenantId: 't1', source: 'super_admin', identityId: 'staff-1' };

        await expect(guard.canActivate(contextOf(staff, {}))).resolves.toBe(true);

        expect(kratos.verifyPassword).not.toHaveBeenCalled();
    });
});
