import { applyDecorators, CanActivate, ExecutionContext, Injectable, UseGuards } from '@nestjs/common';
import type { Request } from 'express';

import type { IAuthenticatedUser } from '@app/types';

import { RecentAuthenticationService } from './recent-authentication.service';

/**
 * Runs after the global guards, so permission and tenant state are refused before Kratos is asked, and before the
 * idempotency interceptor, so the same `Idempotency-Key` serves the repeated call (v5.5 API §2).
 */
@Injectable()
export class RecentAuthenticationGuard implements CanActivate {
    constructor(private readonly recentAuthentication: RecentAuthenticationService) {}

    async canActivate(context: ExecutionContext): Promise<boolean> {
        const { user } = context.switchToHttp().getRequest<Request & { user?: IAuthenticatedUser }>();
        await this.recentAuthentication.assertRecent(user);
        return true;
    }
}

/** The route changes money configuration: it needs a sign-in from the last five minutes (US1.2.8). */
export const RequiresRecentAuthentication = (): MethodDecorator & ClassDecorator => applyDecorators(UseGuards(RecentAuthenticationGuard));
