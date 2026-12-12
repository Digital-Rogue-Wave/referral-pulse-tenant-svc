import { HttpStatus, Injectable, NotFoundException, BadRequestException } from '@nestjs/common';
import { randomBytes } from 'crypto';
import type { Prisma } from '@prisma-gen/generated/client';

import { BaseException } from '@common/exceptions/base.exceptions';
import { sha256Hex } from '@common/helper/hashing';
import { RoleEnum } from '@common/enums/role.enum';

import { DatabaseService } from '@app/database/database.service';
import { PrivilegedDatabaseService } from '@app/database/privileged-database.service';
import { TenantContextService } from '@common/tenant-aware/tenant-context.service';
import { TenantAwareService } from '@common/tenant-aware/tenant-aware.service';
import { TransactionEventEmitterService } from '@common/events/transaction-event-emitter.service';
import { AppLoggerService } from '@common/logging/app-logger.service';
import { cursorPage, CursorPage, ListQueryDto } from '@common/http-contract/cursor-page';
import { InvitationStatusEnum } from '@common/enums/invitation.enum';
import type { IAuthenticatedUser } from '@app/types';

import {
    CreateInvitationDto,
    InvitationProps,
    InvitationResponse,
    PublicInvitationResponse,
    invitationResponseMapper,
    publicInvitationResponseMapper,
    InvitationCreatedEvent,
    InvitationResentEvent
} from '@domains/invitation';
import { TenantStatus } from '@domains/tenant/tenant.types';
import { UserInvitedEvent, UserResponse, userResponseMapper } from '@domains/user';

import { UsersService } from '@app/features/users/users.service';
import { RoleGrantPolicy } from '@app/features/users/role-grant.policy';

/**
 * Tenant member invitations (sanctioned extension — not in the canonical API contract; see NOTE.md).
 * Admin side is tenant-scoped (create/list/resend/revoke); acceptance is token-based and reuses the
 * invitee's own Ory identity (Kratos owns credentials) to provision the membership.
 *
 * Only a SHA-256 of the token is stored; the token itself exists only in the invitee's email link.
 * The inviter's rank bounds the role they can invite at (RoleGrantPolicy), and acceptance is atomic: the
 * invitation is claimed PENDING→ACCEPTED in the same transaction that creates the membership.
 */
@Injectable()
export class InvitationService {
    private readonly INVITATION_TTL_DAYS = 7;

    constructor(
        private readonly prisma: DatabaseService,
        private readonly privileged: PrivilegedDatabaseService,
        private readonly tenantContext: TenantContextService,
        private readonly tenantAware: TenantAwareService,
        private readonly txEventEmitter: TransactionEventEmitterService,
        private readonly usersService: UsersService,
        private readonly logger: AppLoggerService
    ) {
        this.logger.setContext(InvitationService.name);
    }

    /** Tenant-scoped Invitation delegate */
    private get invitation() {
        return this.tenantAware.forModel(this.prisma.invitation);
    }

    async create(actor: IAuthenticatedUser, dto: CreateInvitationDto): Promise<InvitationResponse> {
        RoleGrantPolicy.assertCanGrant(await this.usersService.roleOf(actor), dto.role);
        const actingUserId = actor.userId;
        await this.assertTenantNotClosing(actor.tenantId);
        const existing = await this.invitation.findFirst({ where: { email: dto.email, status: InvitationStatusEnum.PENDING } });
        if (existing) {
            // v5.5 US1.3.13: inviting an address whose invitation is pending sends it again, at the role now asked for.
            return this.resend(existing.id, actingUserId, dto.role);
        }
        const saved = await this.prisma.$transaction((tx) =>
            this.issue(tx, { tenantId: actor.tenantId, email: dto.email, role: dto.role, actingUserId })
        );

        this.logger.log(`Invitation created: ${saved.id}`, { invitationId: saved.id });
        return invitationResponseMapper.toResponse(saved);
    }

    /**
     * Writes a PENDING invitation inside the caller's transaction and queues its email. Callers check who may
     * invite at which role; the Owner of a platform-created tenant is never invited (US1.1.7).
     */
    async issue(
        tx: Prisma.TransactionClient,
        params: { tenantId: string; email: string; role: RoleEnum; actingUserId: string; invitedUserId?: string }
    ): Promise<InvitationProps> {
        const token = this.generateToken();
        const expiresAt = this.expiry();
        const created = (await tx.invitation.create({
            data: {
                tenantId: params.tenantId,
                email: params.email,
                role: params.role,
                status: InvitationStatusEnum.PENDING,
                tokenHash: sha256Hex(token),
                expiresAt
            }
        })) as InvitationProps;
        await this.usersService.addInvited(tx, { tenantId: params.tenantId, email: params.email, role: params.role, userId: params.invitedUserId });
        // The invitation email needs the raw token, so this in-process event carries it; it is never published.
        this.txEventEmitter.emitAfterCommit(
            'invitation.created',
            new InvitationCreatedEvent(
                created.id,
                created.tenantId,
                { invitationId: created.id, tenantId: created.tenantId, email: created.email, role: created.role, token, expiresAt },
                params.actingUserId
            )
        );
        this.txEventEmitter.emitAfterCommit('user.invited', new UserInvitedEvent(created.id, created.tenantId, created.role, params.actingUserId));
        return created;
    }

    async findAll(query: ListQueryDto): Promise<CursorPage<InvitationResponse>> {
        return cursorPage(this.prisma.invitation, this.tenantAware.withTenantFilter({ deletedAt: null }), query, (row) =>
            invitationResponseMapper.toResponse(row as InvitationProps)
        );
    }

    async resend(id: string, actingUserId: string, role?: RoleEnum): Promise<InvitationResponse> {
        const existing = (await this.invitation.findUnique({ where: { id } })) as InvitationProps | null;
        if (!existing) {
            throw new NotFoundException(`Invitation with ID ${id} not found`);
        }
        if (existing.status !== InvitationStatusEnum.PENDING) {
            throw new BadRequestException(`Only pending invitations can be resent (current status: ${existing.status})`);
        }

        await this.assertTenantNotClosing(existing.tenantId);

        const token = this.generateToken();
        const newExpiresAt = this.expiry();
        // In a transaction, so the audit row commits with the new token (US1.9.1 F8). `existing` was read
        // through the tenant filter, so the id belongs to this tenant.
        const updated = await this.prisma.$transaction(async (tx) => {
            const row = (await tx.invitation.update({
                where: { id },
                data: { tokenHash: sha256Hex(token), expiresAt: newExpiresAt, ...(role ? { role } : {}) }
            })) as InvitationProps;
            if (role && role !== existing.role) {
                await this.usersService.addInvited(tx, { tenantId: row.tenantId, email: row.email, role });
            }
            this.txEventEmitter.emitAfterCommit(
                'invitation.resent',
                new InvitationResentEvent(
                    row.id,
                    row.tenantId,
                    {
                        invitationId: row.id,
                        tenantId: row.tenantId,
                        email: row.email,
                        role: row.role,
                        token,
                        newExpiresAt,
                        resentAt: new Date()
                    },
                    actingUserId
                )
            );
            return row;
        });

        this.logger.log(`Invitation resent: ${id}`, { invitationId: id });
        return invitationResponseMapper.toResponse(updated);
    }

    async revoke(id: string, actingUserId: string): Promise<void> {
        const existing = (await this.invitation.findUnique({ where: { id } })) as InvitationProps | null;
        if (!existing) {
            throw new NotFoundException(`Invitation with ID ${id} not found`);
        }

        await this.prisma.$transaction(async (tx) => {
            await tx.invitation.update({ where: { id }, data: { status: InvitationStatusEnum.REVOKED } });
            await this.usersService.removeInvited(tx, existing.tenantId, existing.email);
        });
        this.logger.log(`Invitation revoked: ${id}`, { invitationId: id, revokedBy: actingUserId });
    }

    async getByToken(token: string): Promise<PublicInvitationResponse> {
        const invitation = await this.resolveRedeemable(token);
        return publicInvitationResponseMapper.toResponse(invitation);
    }

    /**
     * Accepts an invitation for the signed-in identity. The address is taken from Ory (the credential
     * authority) and must match the invitation; the claim and the membership commit together, so the same
     * invitation can never be redeemed twice.
     */
    async accept(token: string, authUser: IAuthenticatedUser): Promise<UserResponse> {
        const invitation = await this.resolveRedeemable(token);
        if (!authUser.identityId) {
            throw new BaseException('authentication_error', 'A signed-in user is required', HttpStatus.UNAUTHORIZED);
        }
        const identity = await this.usersService.identityOf(authUser.identityId);
        if (identity.email.toLowerCase() !== invitation.email.toLowerCase()) {
            throw new BaseException('authorization_error', 'This invitation was issued to a different email address', HttpStatus.FORBIDDEN);
        }
        await this.assertTenantNotClosing(invitation.tenantId);

        // The invitee has no tenant yet: the invitation's tenant scopes the join (row-level security).
        const member = await this.inTenantOf(invitation, () =>
            this.prisma.$transaction(async (tx) => {
                const claimed = await tx.invitation.updateMany({
                    where: { id: invitation.id, status: InvitationStatusEnum.PENDING },
                    data: { status: InvitationStatusEnum.ACCEPTED }
                });
                if (claimed.count === 0) {
                    throw new BaseException('state_conflict', 'This invitation has already been used', HttpStatus.CONFLICT);
                }
                return this.usersService.joinByInvitation(tx, invitation.tenantId, identity, invitation.role as RoleEnum, null);
            })
        );

        this.logger.log(`Invitation accepted: ${invitation.id}`, { invitationId: invitation.id, userId: member.id, tenantId: invitation.tenantId });
        return userResponseMapper.toResponse(member);
    }

    /** Load a PENDING, non-expired invitation by token (no tenant context); marks it EXPIRED on lapse. */
    private async resolveRedeemable(token: string): Promise<InvitationProps> {
        // Privileged read: the token is what tells us the tenant (v5.2 DB Model §0.8).
        const invitation = (await this.privileged.invitation.findUnique({ where: { tokenHash: sha256Hex(token) } })) as InvitationProps | null;
        if (!invitation || invitation.deletedAt) {
            throw new NotFoundException('Invitation not found');
        }
        if (invitation.status !== InvitationStatusEnum.PENDING) {
            throw new BadRequestException(`Invitation is ${invitation.status.toLowerCase()}`);
        }
        if (invitation.expiresAt.getTime() < Date.now()) {
            await this.inTenantOf(invitation, async () => {
                await this.prisma.invitation.update({ where: { id: invitation.id }, data: { status: InvitationStatusEnum.EXPIRED } });
            });
            throw new BadRequestException('Invitation has expired');
        }
        return invitation;
    }

    /** v5.5 US1.3.13: nobody joins an account during its closure window. Privileged read: an invitee has no tenant yet. */
    private async assertTenantNotClosing(tenantId: string): Promise<void> {
        const tenant = await this.privileged.tenant.findUnique({ where: { id: tenantId }, select: { status: true } });
        if (tenant?.status === TenantStatus.CLOSING) {
            throw new BaseException('tenant_closing', 'This account is closing: nobody can join it', HttpStatus.CONFLICT);
        }
    }

    private inTenantOf<T>(invitation: InvitationProps, work: () => Promise<T>): Promise<T> {
        return this.tenantContext.runWithContext({ tenantId: invitation.tenantId }, work);
    }

    // --- crypto / ttl helpers ---

    private generateToken(): string {
        return randomBytes(32).toString('base64url');
    }

    private expiry(): Date {
        return new Date(Date.now() + this.INVITATION_TTL_DAYS * 24 * 60 * 60 * 1000);
    }
}
