import { HttpStatus, Injectable } from '@nestjs/common';
import type { Prisma } from '@prisma-gen/generated/client';

import { DatabaseService } from '@app/database/database.service';
import { TenantAwareService } from '@common/tenant-aware/tenant-aware.service';
import { TransactionEventEmitterService } from '@common/events/transaction-event-emitter.service';
import { AppLoggerService } from '@common/logging/app-logger.service';
import { KratosService } from '@common/auth/kratos.service';
import { BaseException } from '@common/exceptions/base.exceptions';
import { hashEmail } from '@common/helper/hashing';
import { cursorPage, CursorPage, ListQueryDto } from '@common/http-contract/cursor-page';
import { RoleEnum } from '@common/enums/role.enum';
import type { IAuthenticatedUser } from '@app/types';

import {
    AddUserDto,
    UpdateUserRoleDto,
    UserDisabledEvent,
    UserEnabledEvent,
    UserProps,
    UserRegisteredEvent,
    UserRemovedEvent,
    UserResponse,
    userResponseMapper,
    UserRoleChangedEvent
} from '@domains/user';

import { TenantEvents, TenantOwnershipTransferredEvent } from '@domains/tenant/events/tenant.events';

import { RoleGrantPolicy } from './role-grant.policy';
import { PlanLimitService } from '@app/features/billing/plan-limit.service';
import { SessionIndexService } from '@app/features/session/session-index.service';

/**
 * `GET /v1/users/me` (v5.2 API §3.17): "the caller: id, email, role, perms[] snapshot, tenant", for any JWT. A token
 * with no tenant (an invitee, a removed or disabled member) has no user id, role, permissions or tenant.
 */
export interface UserMeResponse {
    id: string | null;
    email: string | null;
    name: string | null;
    role: string | null;
    perms: string[];
    tenant: { id: string; name: string; slug: string } | null;
}

/** The identity being made a member — always read from Ory, never from a request body. */
export interface MemberIdentity {
    identityId: string;
    email: string;
    name?: string | null;
}

/**
 * Roles whose last holder a tenant cannot be left without. Only the Owner, since R-ACT-01 retired
 * `ADMIN` — `remove()` refuses an Owner outright, so this now bites only on a demotion.
 */
const PRIVILEGED_ROLES: RoleEnum[] = [RoleEnum.OWNER];

/**
 * Tenant membership: who belongs to which tenant, with which role.
 *
 * `users` + `user_roles` are the write model; every change emits a domain event after commit, and
 * KetoSyncListener mirrors it into Ory Keto through the outbox (the Keto reconciler repairs any gap).
 * Ory Kratos owns credentials; one identity belongs to exactly one tenant (DB Model §3).
 */
@Injectable()
export class UsersService {
    constructor(
        private readonly prisma: DatabaseService,
        private readonly tenantAware: TenantAwareService,
        private readonly txEventEmitter: TransactionEventEmitterService,
        private readonly kratos: KratosService,
        private readonly logger: AppLoggerService,
        private readonly planLimits: PlanLimitService,
        private readonly sessions: SessionIndexService
    ) {
        this.logger.setContext(UsersService.name);
    }

    /** Tenant-scoped User delegate */
    private get user() {
        return this.tenantAware.forModel(this.prisma.user);
    }

    /** Adds an existing Ory identity to the caller's tenant. */
    async addUser(actor: IAuthenticatedUser, dto: AddUserDto): Promise<UserResponse> {
        RoleGrantPolicy.assertCanGrant(await this.roleOf(actor), dto.role);
        await this.planLimits.assertSeatAvailable(actor.tenantId);
        const identity = await this.identityOf(dto.kratosIdentityId);

        const member = await this.prisma.$transaction((tx) =>
            this.createMembership(tx, { tenantId: actor.tenantId, identity, role: dto.role, assignedBy: actor.userId })
        );
        return userResponseMapper.toResponse(member);
    }

    /** Creates the Owner membership of a brand-new tenant, inside the tenant-creation transaction. */
    /** `userId`: the id `tenant.created` already announced as the Owner's (`TenantService.insertTenant`). */
    async createOwner(tx: Prisma.TransactionClient, tenantId: string, identity: MemberIdentity, userId?: string): Promise<UserProps> {
        return this.createMembership(tx, { tenantId, identity, role: RoleEnum.OWNER, assignedBy: null, userId });
    }

    /** Invitation acceptance: the invitation fixed the tenant and role; the inviter's grant was checked at invite time. */
    async joinByInvitation(
        tx: Prisma.TransactionClient,
        tenantId: string,
        identity: MemberIdentity,
        role: RoleEnum,
        invitedBy: string | null
    ): Promise<UserProps> {
        return this.createMembership(tx, { tenantId, identity, role, assignedBy: invitedBy });
    }

    /**
     * v5.2 DB Model users.status `invited`: the invitee is a user of the tenant from the moment they are invited, with
     * no Ory identity and no Keto role yet. Accepting the invitation activates this row (`createMembership`). A
     * re-invitation of the same address reuses it; a removed membership with that address is history and is replaced.
     */
    async addInvited(tx: Prisma.TransactionClient, params: { tenantId: string; email: string; role: RoleEnum; userId?: string }): Promise<UserProps> {
        const existing = (await tx.user.findFirst({
            where: { tenantId: params.tenantId, email: { equals: params.email, mode: 'insensitive' } }
        })) as UserProps | null;
        if (existing && !existing.deletedAt && existing.status !== 'invited') {
            throw new BaseException('duplicate_resource', `${params.email} is already a member of this tenant`, HttpStatus.CONFLICT);
        }
        if (existing?.status === 'invited' && !existing.deletedAt) {
            return (await tx.user.update({ where: { id: existing.id }, data: { role: params.role } })) as UserProps;
        }
        if (existing) {
            await tx.user.delete({ where: { id: existing.id } });
        }
        return (await tx.user.create({
            data: {
                id: params.userId,
                tenantId: params.tenantId,
                email: params.email,
                emailHash: hashEmail(params.email),
                role: params.role,
                status: 'invited'
            }
        })) as UserProps;
    }

    /** A revoked invitation leaves no invited user behind; a member who already joined is untouched. */
    async removeInvited(tx: Prisma.TransactionClient, tenantId: string, email: string): Promise<void> {
        await tx.user.deleteMany({ where: { tenantId, status: 'invited', email: { equals: email, mode: 'insensitive' } } });
    }

    async findAll(query: ListQueryDto): Promise<CursorPage<UserResponse>> {
        return cursorPage(this.prisma.user, this.tenantAware.withTenantFilter({ deletedAt: null }), query, (row) =>
            userResponseMapper.toResponse(row as UserProps)
        );
    }

    async findById(id: string): Promise<UserResponse> {
        return userResponseMapper.toResponse(await this.findMember(id));
    }

    async updateRole(actor: IAuthenticatedUser, id: string, dto: UpdateUserRoleDto): Promise<UserResponse> {
        const actorRole = await this.roleOf(actor);
        const target = await this.findMember(id);
        RoleGrantPolicy.assertCanManage(actorRole, actor.userId, { id: target.id, role: target.role as RoleEnum }, { ownRoleChange: true });
        RoleGrantPolicy.assertCanGrant(actorRole, dto.role);
        if (target.role === dto.role) {
            return userResponseMapper.toResponse(target);
        }
        if (PRIVILEGED_ROLES.includes(target.role as RoleEnum) && !PRIVILEGED_ROLES.includes(dto.role)) {
            await this.assertNotLastPrivilegedUser(target.tenantId);
        }

        const updated = await this.prisma.$transaction(async (tx) => {
            const saved = (await tx.user.update({ where: { id }, data: { role: dto.role } })) as UserProps;
            await this.replaceRoleProjection(tx, saved, dto.role, actor.userId);
            this.txEventEmitter.emitAfterCommit(
                'user.role_changed',
                new UserRoleChangedEvent(id, saved.tenantId, target.role, dto.role, actor.userId)
            );
            return saved;
        });

        this.logger.log('User role updated', { userId: id, oldRole: target.role, newRole: dto.role });
        return userResponseMapper.toResponse(updated);
    }

    /**
     * Removes a member: the row is soft-deleted, the role projection cleared, the Keto membership revoked
     * (via the event) and every Ory session of the identity ended, so access stops now rather than at the
     * next token refresh.
     */
    async remove(actor: IAuthenticatedUser, id: string): Promise<void> {
        const actorRole = await this.roleOf(actor);
        const target = await this.findMember(id);
        RoleGrantPolicy.assertCanManage(actorRole, actor.userId, { id: target.id, role: target.role as RoleEnum });
        // Owner is the only privileged role since R-ACT-01, so this refusal subsumes the
        // last-privileged-member check that used to follow it.
        if (target.role === RoleEnum.OWNER) {
            throw new BaseException('state_conflict', 'Transfer ownership before removing the Owner', HttpStatus.CONFLICT);
        }

        await this.prisma.$transaction(async (tx) => {
            await tx.user.update({ where: { id }, data: { status: 'disabled', deletedAt: new Date() } });
            await tx.userRole.deleteMany({ where: { userId: id } });
            this.txEventEmitter.emitAfterCommit('user.removed', new UserRemovedEvent(id, target.tenantId, target.role, actor.userId));
        });

        await this.endSessions(target, 'removed');
        this.logger.log('User removed', { userId: id, removedBy: actor.userId });
    }

    /**
     * Disables a member, reversibly (E1 decision D5): the row stays, `status = disabled` and `disabled_at`
     * are set, and the event revokes the Keto membership and drops cached exchanges; Ory sessions end now.
     * Disabling a member already disabled answers with them unchanged.
     */
    async disable(actor: IAuthenticatedUser, id: string): Promise<UserResponse> {
        const target = await this.assertManageable(actor, id, 'Transfer ownership before disabling the Owner');
        if (target.disabledAt) {
            return userResponseMapper.toResponse(target);
        }
        const updated = await this.prisma.$transaction(async (tx) => {
            const saved = (await tx.user.update({ where: { id }, data: { status: 'disabled', disabledAt: new Date() } })) as UserProps;
            this.txEventEmitter.emitAfterCommit('user.disabled', new UserDisabledEvent(id, saved.tenantId, saved.role, actor.userId));
            return saved;
        });
        await this.endSessions(target, 'disabled');
        this.logger.log('User disabled', { userId: id, disabledBy: actor.userId });
        return userResponseMapper.toResponse(updated);
    }

    /** Enables a disabled member: their stored role's Keto membership is restored. An active member is answered unchanged. */
    async enable(actor: IAuthenticatedUser, id: string): Promise<UserResponse> {
        const target = await this.assertManageable(actor, id, 'The Owner is never disabled');
        if (!target.disabledAt) {
            return userResponseMapper.toResponse(target);
        }
        const updated = await this.prisma.$transaction(async (tx) => {
            const saved = (await tx.user.update({ where: { id }, data: { status: 'active', disabledAt: null } })) as UserProps;
            this.txEventEmitter.emitAfterCommit('user.enabled', new UserEnabledEvent(id, saved.tenantId, saved.role, actor.userId));
            return saved;
        });
        this.logger.log('User enabled', { userId: id, enabledBy: actor.userId });
        return userResponseMapper.toResponse(updated);
    }

    /**
     * The Owner hands the tenant to another member. The new Owner is promoted and the previous Owner
     * becomes a Campaign Manager, atomically — a tenant always has exactly one Owner.
     *
     * The outgoing Owner used to become an `ADMIN`; R-ACT-01 retired that role, and `OPERATOR` is the
     * highest standard role below Owner. It is a demotion either way — the alternative, leaving them
     * an Owner until someone else acts, is the one shape this method exists to prevent.
     */
    async transferOwnership(actor: IAuthenticatedUser, newOwnerId: string): Promise<void> {
        if ((await this.roleOf(actor)) !== RoleEnum.OWNER) {
            throw new BaseException('insufficient_permissions', 'Only the Owner can transfer ownership', HttpStatus.FORBIDDEN);
        }
        const target = await this.findMember(newOwnerId);
        if (target.id === actor.userId) {
            throw new BaseException('invalid_request', 'You already own this tenant', HttpStatus.BAD_REQUEST);
        }

        await this.prisma.$transaction(async (tx) => {
            const promoted = (await tx.user.update({ where: { id: target.id }, data: { role: RoleEnum.OWNER } })) as UserProps;
            const demoted = (await tx.user.update({ where: { id: actor.userId }, data: { role: RoleEnum.OPERATOR } })) as UserProps;
            await this.replaceRoleProjection(tx, promoted, RoleEnum.OWNER, actor.userId);
            await this.replaceRoleProjection(tx, demoted, RoleEnum.OPERATOR, actor.userId);
            this.txEventEmitter.emitAfterCommit(
                'user.role_changed',
                new UserRoleChangedEvent(promoted.id, promoted.tenantId, target.role, RoleEnum.OWNER, actor.userId)
            );
            this.txEventEmitter.emitAfterCommit(
                'user.role_changed',
                new UserRoleChangedEvent(demoted.id, demoted.tenantId, RoleEnum.OWNER, RoleEnum.OPERATOR, actor.userId)
            );
            this.txEventEmitter.emitAfterCommit(
                TenantEvents.OWNERSHIP_TRANSFERRED,
                new TenantOwnershipTransferredEvent(actor.tenantId, actor.tenantId, actor.userId, promoted.id, new Date(), actor.userId)
            );
        });
        this.logger.log('Tenant ownership transferred', { tenantId: actor.tenantId, from: actor.userId, to: target.id });
    }

    async getMe(authUser: IAuthenticatedUser): Promise<UserMeResponse> {
        if (!authUser.tenantId || !authUser.userId) {
            return { id: null, email: authUser.email ?? null, name: null, role: null, perms: [], tenant: null };
        }
        const [record, tenant] = await Promise.all([
            this.prisma.user.findFirst({
                where: { id: authUser.userId, tenantId: authUser.tenantId, deletedAt: null },
                select: { email: true, name: true, role: true }
            }),
            this.prisma.tenant.findUnique({ where: { id: authUser.tenantId }, select: { id: true, name: true, slug: true } })
        ]);
        return {
            id: authUser.userId,
            email: record?.email ?? authUser.email ?? null,
            name: record?.name ?? null,
            role: record?.role ?? null,
            perms: authUser.perms ?? [],
            tenant
        };
    }

    /** The acting user's role, read from the membership — the JWT carries permissions, not the role. */
    async roleOf(actor: IAuthenticatedUser): Promise<RoleEnum> {
        const record = await this.prisma.user.findFirst({
            where: { id: actor.userId, tenantId: actor.tenantId, deletedAt: null },
            select: { role: true }
        });
        if (!record) {
            throw new BaseException('insufficient_permissions', 'You are not a member of this tenant', HttpStatus.FORBIDDEN);
        }
        return record.role as RoleEnum;
    }

    /** Reads the identity's email and name from Ory Kratos (the credential authority). */
    async identityOf(identityId: string): Promise<MemberIdentity> {
        const identity = await this.kratos.getIdentity(identityId);
        const email = identity.traits?.email;
        if (!email) {
            throw new BaseException('invalid_request', 'The identity has no email address', HttpStatus.UNPROCESSABLE_ENTITY);
        }
        const name = [identity.traits.firstname, identity.traits.lastname].filter(Boolean).join(' ') || null;
        return { identityId: identity.id, email, name };
    }

    private async createMembership(
        tx: Prisma.TransactionClient,
        input: { tenantId: string; identity: MemberIdentity; role: RoleEnum; assignedBy: string | null; userId?: string }
    ): Promise<UserProps> {
        const existing = await tx.user.findUnique({ where: { kratosIdentityId: input.identity.identityId } });
        if (existing && !existing.deletedAt) {
            throw new BaseException('duplicate_resource', 'This identity already belongs to a tenant', HttpStatus.CONFLICT);
        }
        if (existing) {
            // A removed membership frees the identity; the old row is history only, so it is replaced.
            await tx.user.delete({ where: { id: existing.id } });
        }

        const member = {
            kratosIdentityId: input.identity.identityId,
            email: input.identity.email,
            emailHash: hashEmail(input.identity.email),
            name: input.identity.name ?? null,
            role: input.role,
            status: 'active'
        };
        // An invitation already made this person an `invited` user of the tenant: accepting activates that row.
        const invited = await tx.user.findFirst({
            where: { tenantId: input.tenantId, status: 'invited', deletedAt: null, email: { equals: input.identity.email, mode: 'insensitive' } },
            select: { id: true }
        });
        const saved = (
            invited
                ? await tx.user.update({ where: { id: invited.id }, data: member })
                : await tx.user.create({ data: { id: input.userId, tenantId: input.tenantId, ...member } })
        ) as UserProps;
        await this.replaceRoleProjection(tx, saved, input.role, input.assignedBy);

        this.txEventEmitter.emitAfterCommit(
            'user.registered',
            new UserRegisteredEvent(saved.id, saved.tenantId, input.role, input.assignedBy ?? saved.id)
        );
        this.logger.log('Member provisioned', { userId: saved.id, tenantId: saved.tenantId, role: input.role });
        return saved;
    }

    /** The same rules as a removal: never yourself, never a rank at or above your own, never the Owner. */
    private async assertManageable(actor: IAuthenticatedUser, id: string, ownerMessage: string): Promise<UserProps> {
        const actorRole = await this.roleOf(actor);
        const target = await this.findMember(id);
        RoleGrantPolicy.assertCanManage(actorRole, actor.userId, { id: target.id, role: target.role as RoleEnum });
        if (target.role === RoleEnum.OWNER) {
            throw new BaseException('state_conflict', ownerMessage, HttpStatus.CONFLICT);
        }
        return target;
    }

    /**
     * Ends a member's sessions now, not when their tokens expire: revoked in the session index (v5.2 DB Model §3, US1.2.4),
     * so their tokens are refused on the next request, and ended in Ory Kratos.
     */
    private async endSessions(target: UserProps, reason: string): Promise<void> {
        try {
            await this.sessions.revokeUser(target.id);
        } catch (error) {
            this.logger.error(`Could not revoke the ${reason} user’s sessions`, error instanceof Error ? error.stack : undefined, {
                userId: target.id
            });
        }
        if (!target.kratosIdentityId) {
            return;
        }
        await this.kratos.revokeSessions(target.kratosIdentityId).catch((error: unknown) => {
            this.logger.warn(`Could not revoke the ${reason} user’s Ory sessions`, {
                userId: target.id,
                reason: error instanceof Error ? error.message : 'unknown'
            });
        });
    }

    private async findMember(id: string): Promise<UserProps> {
        const user = (await this.user.findFirst({ where: { id, deletedAt: null } })) as UserProps | null;
        if (!user) {
            throw new BaseException('resource_not_found', `User ${id} not found`, HttpStatus.NOT_FOUND);
        }
        return user;
    }

    /** Prevent removing/downgrading the last Owner/Admin in a tenant. */
    private async assertNotLastPrivilegedUser(tenantId: string): Promise<void> {
        const privilegedCount = await this.prisma.user.count({ where: { tenantId, role: { in: PRIVILEGED_ROLES }, deletedAt: null } });
        if (privilegedCount <= 1) {
            throw new BaseException('state_conflict', 'Cannot downgrade the last Owner in the tenant', HttpStatus.CONFLICT);
        }
    }

    /** The `user_roles` display projection (DB Model §3) — one row per member, replaced on change. */
    private async replaceRoleProjection(tx: Prisma.TransactionClient, user: UserProps, roleName: RoleEnum, assignedBy: string | null): Promise<void> {
        const role = await tx.role.findUnique({ where: { name: roleName }, select: { id: true } });
        if (!role) {
            throw new BaseException('internal_error', `Role catalog is missing ${roleName} — run the seed`, HttpStatus.INTERNAL_SERVER_ERROR);
        }
        await tx.userRole.deleteMany({ where: { userId: user.id } });
        await tx.userRole.create({ data: { userId: user.id, roleId: role.id, tenantId: user.tenantId, assignedBy } });
    }
}
