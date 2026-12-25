import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { AllConfigType } from '@app/config/config.type';
import { Prisma } from '@prisma-gen/generated/client';

import { PrivilegedDatabaseService } from '@app/database/privileged-database.service';
import { KratosService } from '@common/auth/kratos.service';
import { TransactionEventEmitterService } from '@common/events/transaction-event-emitter.service';
import { AppLoggerService } from '@common/logging/app-logger.service';
import { TenantStatus } from '@domains/tenant/tenant.types';
import { TenantClosedEvent, TenantDeletedEvent, TenantEvents } from '@domains/tenant/events/tenant.events';
import { SERVICE_ACTOR } from '@common/events/actor';
import { BillingService } from '@app/features/billing/billing.service';
import { erasedMemberData, isErasedMember } from '@app/features/users/member-erasure';

/** Tenants processed per sweep; the next sweep takes the rest. */
const SWEEP_BATCH = 20;

/**
 * The tenant deletion saga (API Contract §8.3, DB Model §0.4). Runs once a scheduled deletion is due:
 *
 * 1. Billing: the Stripe subscription ends now, so a deleted tenant is never charged again.
 * 2. Identity: every member's Ory identity is deleted, which ends all their sessions.
 * 3. Data, in one transaction: API keys revoked, members anonymised in place, invitations, preferences and
 *    settings deleted, the tenant closed and its identifying fields cleared, `tenant.deleted` written to the
 *    outbox (other services purge their own data on it; Keto grants are revoked from it).
 *
 * It also ends an account closure (v5.3 R-ACT-12): once a `closing` tenant's 30-day export window has passed, the same
 * saga runs and `tenant.closed` is written alongside `tenant.deleted`.
 *
 * Every step is idempotent, so a failure part-way is completed by the next sweep. A cancelled or not-yet-due
 * deletion is never executed, whatever triggered the run.
 */
@Injectable()
export class TenantDeletionService {
    constructor(
        private readonly prisma: PrivilegedDatabaseService,
        private readonly billing: BillingService,
        private readonly kratos: KratosService,
        private readonly txEventEmitter: TransactionEventEmitterService,
        private readonly logger: AppLoggerService,
        private readonly config: ConfigService<AllConfigType>
    ) {
        this.logger.setContext(TenantDeletionService.name);
    }

    /** Ids of open tenants whose deletion is due, or whose closure export window has ended (v5.3 R-ACT-12), oldest first. */
    async findDue(now = new Date()): Promise<string[]> {
        const due = await this.prisma.tenant.findMany({
            where: {
                status: { not: TenantStatus.CLOSED },
                OR: [{ deletionDueAt: { lte: now } }, { status: TenantStatus.CLOSING, exportWindowEndsAt: { lte: now } }]
            },
            orderBy: [{ deletionDueAt: 'asc' }, { exportWindowEndsAt: 'asc' }],
            select: { id: true },
            take: SWEEP_BATCH
        });
        return due.map((tenant) => tenant.id);
    }

    /** Runs the saga for one tenant. Returns false when there was nothing to do. */
    async execute(tenantId: string, now = new Date()): Promise<boolean> {
        const tenant = await this.prisma.tenant.findUnique({ where: { id: tenantId } });
        if (!tenant || tenant.status === TenantStatus.CLOSED) {
            return false;
        }
        const closureDue = tenant.status === TenantStatus.CLOSING && !!tenant.exportWindowEndsAt && tenant.exportWindowEndsAt <= now;
        const deletionDue = !!tenant.deletionDueAt && tenant.deletionDueAt <= now;
        if (!closureDue && !deletionDue) {
            return false;
        }

        await this.billing.closeForDeletion(tenantId);
        const members = await this.prisma.user.findMany({ where: { tenantId }, select: { id: true, kratosIdentityId: true } });
        for (const member of members.filter((m) => !isErasedMember(m))) {
            // An invited user who never accepted has no Ory identity to delete.
            if (member.kratosIdentityId) {
                await this.kratos.deleteIdentity(member.kratosIdentityId);
            }
        }

        const emailHashKey = this.config.getOrThrow('compliance.emailHashKey', { infer: true });
        await this.prisma.$transaction(async (tx) => {
            await tx.apiKey.updateMany({ where: { tenantId, revokedAt: null }, data: { revokedAt: now, deletedAt: now } });
            for (const member of members.filter((m) => !isErasedMember(m))) {
                await tx.user.update({ where: { id: member.id }, data: erasedMemberData({ id: member.id, tenantId }, now, emailHashKey) });
            }
            await tx.userRole.deleteMany({ where: { tenantId } });
            await tx.invitation.deleteMany({ where: { tenantId } });
            await tx.userNotificationPreference.deleteMany({ where: { tenantId } });
            await tx.tenantSetting.deleteMany({ where: { tenantId } });
            await tx.tenant.update({
                where: { id: tenantId },
                data: {
                    status: TenantStatus.CLOSED,
                    deletedAt: now,
                    name: 'Deleted tenant',
                    slug: `deleted-${tenantId.toLowerCase()}`,
                    customDomain: null,
                    domainVerificationToken: null,
                    imageId: null,
                    metadata: Prisma.DbNull,
                    lockReason: null,
                    deletionReason: null
                }
            });
            this.txEventEmitter.emitAfterCommit(TenantEvents.DELETED, new TenantDeletedEvent(tenantId, tenantId, tenant.name, tenant.slug));
            if (tenant.status === TenantStatus.CLOSING) {
                const requestedBy = await this.closureRequester(tx, tenantId);
                this.txEventEmitter.emitAfterCommit(
                    TenantEvents.CLOSED,
                    new TenantClosedEvent(tenantId, tenantId, requestedBy, tenant.exportWindowEndsAt, now)
                );
            }
        });

        this.logger.log('Tenant deleted', { tenantId, members: members.length });
        return true;
    }

    /** `tenant.closed` repeats who asked for the closure: the actor of the latest `tenant.closing` on the trail. */
    private async closureRequester(tx: Prisma.TransactionClient, tenantId: string): Promise<string> {
        const closing = await tx.auditLog.findFirst({
            where: { tenantId, action: TenantEvents.CLOSING },
            orderBy: { occurredAt: 'desc' },
            select: { actor: true }
        });
        return closing?.actor ?? SERVICE_ACTOR;
    }
}
