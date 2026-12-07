import { applyDecorators, CanActivate, ExecutionContext, HttpStatus, Injectable, UseGuards } from '@nestjs/common';
import type { Request } from 'express';

import { PrivilegedDatabaseService } from '@app/database/privileged-database.service';
import type { IAuthenticatedUser } from '@app/types';
import { BaseException } from '@common/exceptions/base.exceptions';
import { AppLoggerService } from '@common/logging/app-logger.service';

import { KratosService } from './kratos.service';

type PasswordRequest = Request & { user?: IAuthenticatedUser; body?: Record<string, unknown> };

/**
 * v5.3 Product Spec R-ACT-08 / API §2: a change to a Connection, an API key or the widget secret asks for the password
 * again. The password comes in the body as `password` and is taken out of it here, before the route's DTO is
 * validated, so no DTO carries it. A Super Admin has no tenant password; the change is audited as `super_admin.write`.
 * Runs after the global guards: permission and tenant state are refused before Kratos is asked.
 */
@Injectable()
export class PasswordConfirmationGuard implements CanActivate {
    constructor(
        private readonly privileged: PrivilegedDatabaseService,
        private readonly kratos: KratosService,
        private readonly logger: AppLoggerService
    ) {}

    async canActivate(context: ExecutionContext): Promise<boolean> {
        const request = context.switchToHttp().getRequest<PasswordRequest>();
        const password = takePassword(request);
        const user = request.user;
        if (user?.source === 'super_admin') {
            return true;
        }
        if (!password) {
            throw new BaseException('missing_required_field', 'This change asks for your password again', HttpStatus.BAD_REQUEST, 'password');
        }
        const identityId = await this.identityOf(user);
        if (!identityId) {
            throw new BaseException('authentication_error', 'Unable to confirm your identity for this action.', HttpStatus.UNAUTHORIZED);
        }
        if (!(await this.kratos.verifyPassword(identityId, password))) {
            this.logger.warn('Password confirmation failed for a money configuration change', { tenantId: user?.tenantId, userId: user?.userId });
            throw new BaseException('authentication_error', 'Password confirmation failed.', HttpStatus.UNAUTHORIZED);
        }
        return true;
    }

    private async identityOf(user: IAuthenticatedUser | undefined): Promise<string | null> {
        if (!user?.userId) {
            return null;
        }
        // Privileged read with the tenant named: guards run before the request's tenant context is bound.
        const record = await this.privileged.user.findFirst({
            where: { id: user.userId, tenantId: user.tenantId, deletedAt: null },
            select: { kratosIdentityId: true }
        });
        return record?.kratosIdentityId ?? null;
    }
}

function takePassword(request: PasswordRequest): string | undefined {
    const body = request.body;
    if (!body || typeof body !== 'object') {
        return undefined;
    }
    const { password } = body;
    delete body.password;
    return typeof password === 'string' && password.length > 0 ? password : undefined;
}

/** The route asks for the acting user's password again (R-ACT-08). */
export const AsksPasswordAgain = (): MethodDecorator & ClassDecorator => applyDecorators(UseGuards(PasswordConfirmationGuard));
