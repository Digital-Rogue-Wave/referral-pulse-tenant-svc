import { HttpStatus, Injectable } from '@nestjs/common';
import { ulid } from 'ulid';
import { SERVICE_ACTOR } from '@app/features/audit-log/audited-actions';
import { AuditLogWriter } from '@app/features/audit-log/audit-log.writer';

import { BullJobsService } from '@common/bulljobs';
import { ALL_PERMISSIONS, Permission, splitPermission } from '@common/auth/authz/permission-catalog';
import { BaseException } from '@common/exceptions/base.exceptions';
import { AppLoggerService } from '@common/logging/app-logger.service';
import { RedisService } from '@common/redis/redis.service';
import { PrivilegedDatabaseService } from '@app/database/privileged-database.service';
import { BreakGlassGrant, BreakGlassRequest, BreakGlassRequestResponse, BreakGlassResponse, OpenBreakGlassDto } from '@domains/break-glass';

/** One hour (E1 D17), within v5.2 Architecture §2.1's "expiry ≤ 4 h". */
export const BREAK_GLASS_TTL_SECONDS = 60 * 60;
/** How long a request waits for a second Super Admin (not in the spec — to discuss). */
export const BREAK_GLASS_REQUEST_TTL_SECONDS = 4 * 60 * 60;
export const BREAK_GLASS_QUEUE = 'break-glass-expiry';
export const BREAK_GLASS_EXPIRE_JOB = 'expire';

/**
 * What a break-glass token may do: every catalogue permission whose relation is `read`, nothing else. Writes, money
 * and live-checked permissions stay closed — staff look, they never act as the tenant.
 */
export const BREAK_GLASS_PERMISSIONS: readonly Permission[] = ALL_PERMISSIONS.filter((permission) => splitPermission(permission).relation === 'read');

/** A window is access to one tenant's data, so it lives under that tenant (US1.3.7 AC3). A request is found by its id. */
const grantKey = (staffIdentityId: string, tenantId: string): string => `${tenantId}:break-glass:${staffIdentityId}`;
const requestKey = (requestId: string): string => `break-glass-request:${requestId}`;
const superAdmin = (staffIdentityId: string): string => `super_admin:${staffIdentityId}`;
const NOT_TENANT_SCOPED = { tenantScoped: false } as const;

export interface BreakGlassExpiryJob {
    tenantId: string;
    grantId: string;
    staffIdentityId: string;
}

/**
 * Break-glass access (Product Spec R-ACT-02, E1 D17, v5.2 Architecture §2.1): a Super Admin's time-boxed, audit-logged
 * read access to one tenant's data. One Super Admin asks with a reason; a second one approves; the approval opens a
 * window that lives in Redis for one hour, and a BullMQ delayed job closes it and records the expiry. Every request made
 * inside it is audited at the token exchange (`CredentialResolverService`), with the window's reason.
 */
@Injectable()
export class BreakGlassService {
    constructor(
        private readonly prisma: PrivilegedDatabaseService,
        private readonly redis: RedisService,
        private readonly bullJobs: BullJobsService,
        private readonly logger: AppLoggerService,
        private readonly auditLog: AuditLogWriter
    ) {
        this.logger.setContext(BreakGlassService.name);
    }

    /** A Super Admin asks for access, with a reason. Nothing opens until a second Super Admin approves. */
    async request(requesterIdentityId: string, dto: OpenBreakGlassDto): Promise<BreakGlassRequestResponse> {
        const tenant = await this.prisma.tenant.findFirst({ where: { id: dto.tenantId, deletedAt: null }, select: { id: true } });
        if (!tenant) {
            throw new BaseException('tenant_not_found', 'Tenant not found', HttpStatus.NOT_FOUND);
        }
        await this.assertNoOpenWindow(requesterIdentityId, dto.tenantId);

        const requestedAt = new Date();
        const request: BreakGlassRequest = {
            requestId: ulid(),
            requesterIdentityId,
            tenantId: dto.tenantId,
            reason: dto.reason,
            requestedAt: requestedAt.toISOString(),
            lapsesAt: new Date(requestedAt.getTime() + BREAK_GLASS_REQUEST_TTL_SECONDS * 1000).toISOString()
        };
        await this.redis.set(requestKey(request.requestId), request, { ...NOT_TENANT_SCOPED, ttl: BREAK_GLASS_REQUEST_TTL_SECONDS });
        await this.record(request.tenantId, superAdmin(requesterIdentityId), 'break_glass.requested', request.reason, requestedAt, {
            request_id: request.requestId,
            lapses_at: request.lapsesAt
        });
        this.logger.warn('Break-glass requested', { tenantId: request.tenantId, requestId: request.requestId });
        return {
            requestId: request.requestId,
            tenantId: request.tenantId,
            reason: request.reason,
            status: 'pending',
            requestedAt: request.requestedAt,
            lapsesAt: request.lapsesAt
        };
    }

    /**
     * A second Super Admin approves a pending request: the window opens for the one who asked. The request is consumed
     * by deleting it, so two approvals of the same request cannot both open a window.
     */
    async approve(approverIdentityId: string, requestId: string): Promise<BreakGlassResponse> {
        const request = await this.redis.get<BreakGlassRequest>(requestKey(requestId), NOT_TENANT_SCOPED);
        if (!request || new Date(request.lapsesAt).getTime() <= Date.now()) {
            throw new BaseException('resource_not_found', 'No pending break-glass request with this id', HttpStatus.NOT_FOUND);
        }
        if (request.requesterIdentityId === approverIdentityId) {
            throw new BaseException('authorization_error', 'A break-glass request must be approved by a second Super Admin', HttpStatus.FORBIDDEN);
        }
        await this.assertNoOpenWindow(request.requesterIdentityId, request.tenantId);
        if (!(await this.redis.del(requestKey(requestId), false))) {
            throw new BaseException('resource_not_found', 'No pending break-glass request with this id', HttpStatus.NOT_FOUND);
        }

        const openedAt = new Date();
        const grant: BreakGlassGrant = {
            grantId: ulid(),
            staffIdentityId: request.requesterIdentityId,
            tenantId: request.tenantId,
            reason: request.reason,
            openedAt: openedAt.toISOString(),
            expiresAt: new Date(openedAt.getTime() + BREAK_GLASS_TTL_SECONDS * 1000).toISOString()
        };
        const staffIdentityId = grant.staffIdentityId;
        await this.redis.set(grantKey(staffIdentityId, grant.tenantId), grant, { ...NOT_TENANT_SCOPED, ttl: BREAK_GLASS_TTL_SECONDS });
        await this.bullJobs.addDelayedJob<BreakGlassExpiryJob>(
            BREAK_GLASS_QUEUE,
            BREAK_GLASS_EXPIRE_JOB,
            { tenantId: grant.tenantId, grantId: grant.grantId, staffIdentityId },
            BREAK_GLASS_TTL_SECONDS * 1000,
            { jobId: `break-glass-${grant.grantId}` }
        );
        // DB Model §3's action name; the actor is the approver, the window belongs to the requester.
        await this.record(grant.tenantId, superAdmin(approverIdentityId), 'break_glass.granted', grant.reason, openedAt, {
            grant_id: grant.grantId,
            request_id: requestId,
            requested_by: superAdmin(staffIdentityId),
            expires_at: grant.expiresAt
        });
        this.logger.warn('Break-glass window opened', { tenantId: grant.tenantId, grantId: grant.grantId, expiresAt: grant.expiresAt });
        return {
            requestId,
            tenantId: grant.tenantId,
            reason: grant.reason,
            requestedBy: superAdmin(staffIdentityId),
            approvedBy: superAdmin(approverIdentityId),
            openedAt: grant.openedAt,
            expiresAt: grant.expiresAt
        };
    }

    /** The open window of this staff member on this tenant, or null. */
    async activeGrant(staffIdentityId: string, tenantId: string): Promise<BreakGlassGrant | null> {
        const grant = await this.redis.get<BreakGlassGrant>(grantKey(staffIdentityId, tenantId), NOT_TENANT_SCOPED);
        return grant && new Date(grant.expiresAt).getTime() > Date.now() ? grant : null;
    }

    /** One audit row per request made inside the window: which call, under which reason. */
    async recordRead(grant: BreakGlassGrant, request: { method?: string; uri?: string }): Promise<void> {
        await this.audit(grant, 'break_glass.read', new Date(), { method: request.method ?? null, uri: request.uri ?? null });
    }

    /** The delayed job: the window is over. The Redis TTL has normally dropped it already; this makes it certain. */
    async expire(job: BreakGlassExpiryJob): Promise<void> {
        const grant = await this.redis.get<BreakGlassGrant>(grantKey(job.staffIdentityId, job.tenantId), NOT_TENANT_SCOPED);
        if (grant?.grantId === job.grantId) {
            await this.redis.del(grantKey(job.staffIdentityId, job.tenantId), false);
        }
        await this.auditLog.record(this.prisma, [
            {
                id: ulid(),
                tenantId: job.tenantId,
                actor: SERVICE_ACTOR,
                action: 'break_glass.expired',
                targetType: 'staff',
                targetId: job.staffIdentityId,
                after: { grant_id: job.grantId },
                occurredAt: new Date()
            }
        ]);
    }

    private async assertNoOpenWindow(staffIdentityId: string, tenantId: string): Promise<void> {
        if (await this.activeGrant(staffIdentityId, tenantId)) {
            throw new BaseException('state_conflict', 'A break-glass window on this tenant is already open', HttpStatus.CONFLICT);
        }
    }

    private async audit(grant: BreakGlassGrant, action: string, at: Date, after?: Record<string, unknown>): Promise<void> {
        await this.record(grant.tenantId, superAdmin(grant.staffIdentityId), action, grant.reason, at, {
            grant_id: grant.grantId,
            expires_at: grant.expiresAt,
            ...after
        });
    }

    private async record(tenantId: string, actor: string, action: string, reason: string, at: Date, after: Record<string, unknown>): Promise<void> {
        // Every break-glass grant is announced as `audit.logged` (Event Model v5.2 §5.12).
        await this.auditLog.record(this.prisma, [
            { id: ulid(), tenantId, actor, action, targetType: 'tenant', targetId: tenantId, reason, after: after as never, occurredAt: at }
        ]);
    }
}
