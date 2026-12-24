import { HttpStatus, Injectable } from '@nestjs/common';
import { hashEmail } from '@common/helper/keyed-hash';
import { ConfigService } from '@nestjs/config';
import type { AllConfigType } from '@app/config/config.type';
import { PrivilegedDatabaseService } from '@app/database/privileged-database.service';
import { KratosService } from '@common/auth/kratos.service';
import { TransactionEventEmitterService } from '@common/events/transaction-event-emitter.service';
import { BaseException } from '@common/exceptions/base.exceptions';
import { AppLoggerService } from '@common/logging/app-logger.service';
import { RedisService } from '@common/redis/redis.service';
import { SignupDto } from '@domains/tenant';
import { UserEvents, UserSigninReminderRequestedEvent } from '@domains/user';

import { TenantService } from './tenant.service';

const WINDOW_SECONDS = 60 * 60;
/** Sign-ups per hour, per address and per client IP (v5.3 API §2: "public, rate-limited"). */
const LIMIT_PER_EMAIL = 5;
const LIMIT_PER_IP = 20;

/**
 * v5.3 `POST /v1/signup` (Product Spec R-ACT-08). Creates the Kratos identity through the registration flow (Kratos
 * mails the verification link), then the tenant — plan trial, 14-day trial — and its Owner; `tenant.created` lets
 * campaign-service provision the Program. The caller always gets the same 202: an address that already has an
 * account gets a sign-in reminder instead, so the endpoint never reveals that an address is registered.
 */
@Injectable()
export class SignupService {
    constructor(
        private readonly prisma: PrivilegedDatabaseService,
        private readonly kratos: KratosService,
        private readonly tenants: TenantService,
        private readonly redis: RedisService,
        private readonly txEventEmitter: TransactionEventEmitterService,
        private readonly logger: AppLoggerService,
        private readonly config: ConfigService<AllConfigType>
    ) {
        this.logger.setContext(SignupService.name);
    }

    async signup(dto: SignupDto, clientIp: string): Promise<void> {
        const email = dto.email.trim().toLowerCase();
        await this.enforceRateLimit(email, clientIp);

        const member = await this.prisma.user.findFirst({
            where: { email: { equals: email, mode: 'insensitive' }, deletedAt: null, status: { not: 'invited' } },
            select: { id: true, tenantId: true },
            orderBy: { createdAt: 'asc' }
        });
        if (member) {
            await this.remind(member.id, member.tenantId);
            return;
        }

        const registration = await this.kratos.registerWithPassword(email, dto.password, {
            company: { name: dto.companyName, website: dto.websiteUrl }
        });
        if (registration.outcome === 'exists') {
            // A Kratos identity with no membership here (a staff account, an abandoned invitation): nobody to remind.
            this.logger.log('Sign-up for an address Kratos already holds; answered 202');
            return;
        }
        await this.createTenant(registration.identityId, email, dto);
    }

    private async createTenant(identityId: string, email: string, dto: SignupDto): Promise<void> {
        try {
            const tenant = await this.tenants.create(
                { name: dto.companyName, websiteUrl: dto.websiteUrl },
                { identityId, email, name: null },
                { onExisting: 'return' }
            );
            this.logger.log('Self-service sign-up', { tenantId: tenant.id, identityId });
        } catch (error) {
            // No tenant without an identity and no identity without a tenant: the person can sign up again.
            await this.kratos.deleteIdentity(identityId).catch(() => this.logger.warn('Could not delete the orphan identity', { identityId }));
            throw error;
        }
    }

    private async remind(userId: string, tenantId: string): Promise<void> {
        await this.prisma.$transaction(async () => {
            this.txEventEmitter.emitAfterCommit(
                UserEvents.SIGNIN_REMINDER_REQUESTED,
                new UserSigninReminderRequestedEvent(userId, tenantId, new Date())
            );
        });
        this.logger.log('Sign-up for an existing member; sign-in reminder requested', { userId, tenantId });
    }

    private async enforceRateLimit(email: string, clientIp: string): Promise<void> {
        const [byEmail, byIp] = await Promise.all([
            // The address is keyed by its hash: no clear email in Redis. Nobody has a tenant yet, hence the platform's own scope.
            this.redis.countInWindow(
                `signup:email:${hashEmail(email, 'system', this.config.getOrThrow('compliance.emailHashKey', { infer: true }))}`,
                WINDOW_SECONDS
            ),
            this.redis.countInWindow(`signup:ip:${clientIp}`, WINDOW_SECONDS)
        ]);
        if (byEmail > LIMIT_PER_EMAIL || byIp > LIMIT_PER_IP) {
            throw new BaseException('rate_limit_exceeded', 'Too many sign-up attempts; try again later', HttpStatus.TOO_MANY_REQUESTS, undefined, {
                retryAfterSeconds: WINDOW_SECONDS
            });
        }
    }
}
