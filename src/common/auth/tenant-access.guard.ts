import { CanActivate, ExecutionContext, HttpStatus, Injectable, SetMetadata, CustomDecorator } from '@nestjs/common';
import { Reflector } from '@nestjs/core';

import type { Request } from 'express';

import type { IAuthenticatedUser } from '@app/types';
import { IS_PUBLIC_KEY } from '@app/types';

import { PaymentStatusEnum } from '@common/enums/billing.enum';
import { BaseException } from '@common/exceptions/base.exceptions';
import { PlanState, TenantStatus } from '@domains/tenant/tenant.types';

import { ALLOW_LOCKED_TENANT_KEY } from './require-permission.decorator';
import { TenantStateCache } from './tenant-state.cache';

export const ALLOW_UNPAID_TENANT_KEY = 'authz:allow_unpaid_tenant';

/** Billing routes: a tenant locked or restricted for non-payment must still be able to pay. */
export const AllowUnpaidTenant = (): CustomDecorator<string> => SetMetadata(ALLOW_UNPAID_TENANT_KEY, true);

export const ALLOW_TRIAL_LOCKED_KEY = 'authz:allow_trial_locked';

/**
 * v5.3 API §1 / Product Spec R-ACT-09: the routes a tenant whose trial ended without a card still reaches, besides
 * billing (`@AllowUnpaidTenant`): `GET /v1/users/me` and `GET /v1/tenant`.
 */
export const AllowTrialLockedTenant = (): CustomDecorator<string> => SetMetadata(ALLOW_TRIAL_LOCKED_KEY, true);

export const ALLOW_CLOSING_TENANT_KEY = 'authz:allow_closing_tenant';

/** v5.3 R-ACT-12: the write a closing account still makes during its export window — cancelling the closure. */
export const AllowClosingTenant = (): CustomDecorator<string> => SetMetadata(ALLOW_CLOSING_TENANT_KEY, true);

const READ_ONLY_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Global tenant access tiers, evaluated once per request from the tenant's cached state (TenantStateCache):
 *
 * | state                         | effect                                                          |
 * |-------------------------------|-----------------------------------------------------------------|
 * | status `suspended`            | 403 everywhere — a platform action; the tenant contacts support |
 * | status `locked` (self-lock)   | 403 except `@AllowLockedTenant` (unlocking itself)              |
 * | status `closing`              | read and export only: mutations 403 `tenant_closing` except     |
 * |                               | `@AllowClosingTenant` (cancelling the closure, v5.3 R-ACT-12)   |
 * | plan state `trial_locked`     | 402 `trial_expired` except billing and `@AllowTrialLockedTenant` |
 * |                               | (v5.3 R-ACT-09); a Super Admin is never locked                  |
 * | payment `locked`              | 402 except `@AllowUnpaidTenant` (billing, so they can pay)      |
 * | payment `restricted`          | read-only: mutations 402 except `@AllowUnpaidTenant`            |
 *
 * The tenant comes from the verified principal. The previous per-controller guards read it from the
 * request context, which is not populated until after guards run, so the payment tiers never applied.
 * Routes without a tenant (public, service calls, pre-membership onboarding) are not tiered here.
 */
@Injectable()
export class TenantAccessGuard implements CanActivate {
    constructor(
        private readonly reflector: Reflector,
        private readonly tenantState: TenantStateCache
    ) {}

    async canActivate(context: ExecutionContext): Promise<boolean> {
        const targets = [context.getHandler(), context.getClass()];
        if (this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, targets)) {
            return true;
        }
        const request = context.switchToHttp().getRequest<Request>();
        const user = request.user as IAuthenticatedUser | undefined;
        if (!user?.tenantId || user.isServiceToken) {
            return true;
        }

        const tenant = await this.tenantState.get(user.tenantId);
        if (!tenant || tenant.deletedAt || tenant.status === TenantStatus.CLOSED) {
            throw new BaseException('tenant_not_found', 'Tenant not found', HttpStatus.NOT_FOUND);
        }
        if (tenant.status === TenantStatus.SUSPENDED) {
            throw new BaseException('tenant_suspended', 'This account has been suspended. Please contact support.', HttpStatus.FORBIDDEN);
        }
        if (tenant.status === TenantStatus.LOCKED && !this.reflector.getAllAndOverride<boolean>(ALLOW_LOCKED_TENANT_KEY, targets)) {
            throw new BaseException('tenant_locked', 'This account is locked. Unlock it with your password.', HttpStatus.FORBIDDEN, undefined, {
                lockedAt: tenant.lockedAt,
                lockUntil: tenant.lockUntil
            });
        }
        if (
            tenant.status === TenantStatus.CLOSING &&
            !READ_ONLY_METHODS.has(request.method.toUpperCase()) &&
            !this.reflector.getAllAndOverride<boolean>(ALLOW_CLOSING_TENANT_KEY, targets)
        ) {
            throw new BaseException(
                'tenant_closing',
                'This account is closing: it can be read and exported until the window ends, or the closure cancelled.',
                HttpStatus.FORBIDDEN
            );
        }

        if (this.reflector.getAllAndOverride<boolean>(ALLOW_UNPAID_TENANT_KEY, targets)) {
            return true;
        }
        if (
            tenant.planState === PlanState.TRIAL_LOCKED &&
            user.source !== 'super_admin' &&
            !this.reflector.getAllAndOverride<boolean>(ALLOW_TRIAL_LOCKED_KEY, targets)
        ) {
            throw new BaseException(
                'trial_expired',
                'The trial has ended. Add a card in Settings → Billing to continue.',
                HttpStatus.PAYMENT_REQUIRED
            );
        }
        if (tenant.paymentStatus === PaymentStatusEnum.LOCKED) {
            throw new BaseException('payment_required', 'Payment is required to access this resource.', HttpStatus.PAYMENT_REQUIRED);
        }
        if (tenant.paymentStatus === PaymentStatusEnum.RESTRICTED && !READ_ONLY_METHODS.has(request.method.toUpperCase())) {
            throw new BaseException(
                'payment_required',
                'Your account is restricted for non-payment and is currently read-only. Settle the outstanding invoice to restore write access.',
                HttpStatus.PAYMENT_REQUIRED
            );
        }
        return true;
    }
}
