import { CanActivate, ExecutionContext, HttpStatus, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';

import type { Request } from 'express';

import type { IAuthenticatedUser, IExtendedRequest } from '@app/types';
import { IS_PUBLIC_KEY } from '@app/types';

import { BaseException } from '@common/exceptions/base.exceptions';
import { AppLoggerService } from '@common/logging/app-logger.service';

import { AuthorizationService } from './authz/authorization.service';
import type { ServiceCapability } from './authz/keto-tuples';
import { LIVE_CHECK_PERMISSIONS, Permission } from './authz/permission-catalog';
import { DASHBOARD_ONLY_KEY, LIVE_CHECK_KEY, PERMISSIONS_KEY, PLATFORM_ADMIN_KEY, SERVICE_CAPABILITIES_KEY } from './require-permission.decorator';

/** The principals a `@DashboardOnly` route accepts: a dashboard session, or a Super Admin in the platform console. */
const CONSOLE_SOURCES: ReadonlySet<string> = new Set(['dashboard', 'super_admin']);

/**
 * Deny-by-default authorization (API Contract §2).
 *
 * - API-key principals never reach this service: keys are gated to ingestion/SDK, and tenant-service
 *   exposes neither.
 * - Service (client-credentials) principals pass a route marked `@AllowServices` with a live Keto grant for
 *   one of the listed capabilities, or a route's own permission when Keto holds that narrow relation for the
 *   service on the tenant it acts for (API §2 "variants:tenant_acme#write@service:ai-optimizer"; E1 D18).
 *   Humans never pass a route that only lists service capabilities.
 * - Human principals: `@PlatformAdmin` routes need a platform-console token and a live platform grant;
 *   `@RequirePermission` routes are authorized from the JWT `perms` snapshot, except LIVE_CHECK_PERMISSIONS, which
 *   re-check Keto. A Super Admin token (v5.3 API §3.17) carries every permission and passes the live checks: it is
 *   issued only after a live check of the platform admin grant, never authorized by tenant Keto tuples.
 * - `@DashboardOnly` routes refuse every principal but a dashboard session or a Super Admin (Failure Model
 *   §5.3), before any grant is looked at.
 * - The tenant is always the one in the verified token — never a header or a route param.
 */
@Injectable()
export class PermissionGuard implements CanActivate {
    constructor(
        private readonly reflector: Reflector,
        private readonly authorization: AuthorizationService,
        private readonly logger: AppLoggerService
    ) {
        this.logger.setContext(PermissionGuard.name);
    }

    async canActivate(context: ExecutionContext): Promise<boolean> {
        const targets = [context.getHandler(), context.getClass()];
        if (this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, targets)) {
            return true;
        }

        const request = context.switchToHttp().getRequest<Request & IExtendedRequest>();
        const user = request.user as IAuthenticatedUser | undefined;
        if (!user) {
            throw this.denied('No authenticated principal');
        }
        if (user.source === 'api_key') {
            throw this.denied(
                'API keys reach only /v1/events, /v1/events/batch and /v1/sdk/*; call this endpoint with an OAuth2 dashboard access token (Authorization: Bearer <JWT>)'
            );
        }

        if (this.reflector.getAllAndOverride<boolean>(DASHBOARD_ONLY_KEY, targets) && (user.isServiceToken || !CONSOLE_SOURCES.has(user.source))) {
            this.logger.warn('Dashboard-only route refused', { source: user.source, clientId: user.clientId });
            throw this.denied('This endpoint is available in the dashboard only');
        }

        const capabilities = this.reflector.getAllAndOverride<ServiceCapability[]>(SERVICE_CAPABILITIES_KEY, targets) ?? [];
        const permissions = this.reflector.getAllAndOverride<Permission[]>(PERMISSIONS_KEY, targets) ?? [];
        if (user.isServiceToken) {
            // Every service authorization is a live Keto check.
            request.liveChecked = await this.authorizeService(user, capabilities, permissions);
            return true;
        }

        if (this.reflector.getAllAndOverride<boolean>(PLATFORM_ADMIN_KEY, targets)) {
            await this.authorizePlatformAdmin(user);
            request.liveChecked = true;
            return true;
        }

        // A route that names service capabilities and nothing for humans is service-to-service only; without
        // this, a dashboard token would sail through for lack of a human permission to check.
        if (capabilities.length > 0 && permissions.length === 0) {
            throw this.denied('This endpoint is reserved for internal services');
        }
        const liveRoute = this.reflector.getAllAndOverride<boolean>(LIVE_CHECK_KEY, targets) === true;
        for (const permission of permissions) {
            await this.authorizePermission(user, permission, liveRoute);
        }
        request.liveChecked = permissions.some((permission) => liveRoute || LIVE_CHECK_PERMISSIONS.has(permission));
        return true;
    }

    private async authorizeService(user: IAuthenticatedUser, capabilities: ServiceCapability[], permissions: Permission[]): Promise<boolean> {
        const clientId = user.clientId ?? user.userId;
        for (const capability of capabilities) {
            if (await this.authorization.serviceHas(clientId, capability)) {
                return true;
            }
        }
        if (user.tenantId && permissions.length > 0) {
            const held = await Promise.all(
                permissions.map((permission) => this.authorization.serviceHasPermission(clientId, user.tenantId, permission))
            );
            if (held.every(Boolean)) {
                return true;
            }
        }
        this.logger.warn('Service principal denied', { clientId, capabilities });
        throw this.denied('This service is not authorized to call this endpoint');
    }

    /**
     * Super Admins are ReferralAI staff, never tenant subjects (Product Spec R-ACT-02, E1 D17): only a platform-console
     * token (`source: platform`, no tenant) can pass, and only with the live grant `platform:referralai#admin` on the
     * staff identity. A tenant user's token never reaches a platform route, whatever Keto holds for them.
     */
    private async authorizePlatformAdmin(user: IAuthenticatedUser): Promise<void> {
        if (user.source === 'platform' && user.identityId && (await this.authorization.isPlatformAdmin(user.identityId))) {
            return;
        }
        this.logger.warn('Platform-admin route denied', { userId: user.userId, identityId: user.identityId });
        throw this.denied('Platform administrator access required');
    }

    /**
     * A Super Admin principal (v5.3 API §3.17) has a tenant and every permission but no user: it is not a tenant Keto
     * subject. The gateway issued it only after a live check of the platform admin grant, so it passes the live-checked
     * permissions too ("permanent full access", R-ACT-02) — from its token, like every other one.
     */
    private async authorizePermission(user: IAuthenticatedUser, permission: Permission, liveRoute = false): Promise<void> {
        const isSuperAdmin = user.source === 'super_admin';
        if (!user.tenantId || (!user.userId && !isSuperAdmin)) {
            throw this.denied(`Missing permission: ${permission}`);
        }
        const allowed =
            (liveRoute || LIVE_CHECK_PERMISSIONS.has(permission)) && !isSuperAdmin
                ? await this.authorization.userHas(user.userId, user.tenantId, permission)
                : (user.perms ?? []).includes(permission);
        if (!allowed) {
            this.logger.warn('Permission denied', { userId: user.userId, tenantId: user.tenantId, permission });
            throw this.denied(`Missing permission: ${permission}`);
        }
    }

    private denied(message: string): BaseException {
        return new BaseException('authorization_error', message, HttpStatus.FORBIDDEN);
    }
}
