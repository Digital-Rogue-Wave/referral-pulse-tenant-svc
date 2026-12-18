import { HttpStatus, Injectable } from '@nestjs/common';
import { ulid } from 'ulid';

import { DatabaseService } from '@app/database/database.service';
import { PrivilegedDatabaseService } from '@app/database/privileged-database.service';
import { BaseException } from '@common/exceptions/base.exceptions';
import { CursorPage, cursorPage, ListQueryDto } from '@common/http-contract/cursor-page';
import { TransactionEventEmitterService } from '@common/events/transaction-event-emitter.service';
import { AppLoggerService } from '@common/logging/app-logger.service';
import { RoleEnum } from '@common/enums/role.enum';
import { KratosService } from '@common/auth/kratos.service';
import { TenantContextService } from '@common/tenant-aware/tenant-context.service';
import {
    AdminCreateTenantDto,
    AdminTenantCreatedResponse,
    OwnerSetupResponse,
    SignupSource,
    TenantResponse,
    tenantResponseMapper
} from '@domains/tenant';
import { TenantEvents, TenantOwnerSetupLinkIssuedEvent } from '@domains/tenant/events/tenant.events';

import { UsersService } from '../users/users.service';
import { TenantService } from './tenant.service';

/** v5.5 API §3.17: "a Kratos recovery link, valid 7 days". */
const SETUP_LINK_LIFETIME = '168h';

/**
 * Tenant provisioning from the platform console (US1.1.1, Product Spec §4 Super Admin "Tenant provisioning").
 * A Super Admin is never a member of the client's tenant (R-ACT-02): the client's Owner is created with it and receives
 * an account-setup link, never an invitation — invitations are for team members (v5.5 US1.1.7).
 */
@Injectable()
export class AdminTenantService {
    constructor(
        private readonly prisma: DatabaseService,
        private readonly platformPrisma: PrivilegedDatabaseService,
        private readonly tenants: TenantService,
        private readonly users: UsersService,
        private readonly kratos: KratosService,
        private readonly tenantContext: TenantContextService,
        private readonly txEventEmitter: TransactionEventEmitterService,
        private readonly logger: AppLoggerService
    ) {
        this.logger.setContext(AdminTenantService.name);
    }

    /**
     * v5.5 US1.1.7: the Owner is a member from the start, with an identity that has no password yet; the setup link sets
     * it. Kratos is not part of the transaction, so an identity whose tenant could not be written is removed again.
     */
    async create(dto: AdminCreateTenantDto, actor: string): Promise<AdminTenantCreatedResponse> {
        await this.assertOwnerEmailFree(dto.ownerEmail);
        const id = ulid();
        const ownerUserId = ulid();
        const slug = await this.tenants.freeSlug(dto.companyName, id, dto.slug);
        const identityId = await this.kratos.createIdentityForSetup(dto.ownerEmail);
        if (!identityId) {
            throw ownerEmailInUse();
        }

        try {
            const { link, expiresAt } = await this.kratos.createRecoveryLink(identityId, SETUP_LINK_LIFETIME);
            const tenant = await this.prisma.$transaction(async (tx) => {
                const inserted = await this.tenants.insertTenant(tx, {
                    id,
                    name: dto.companyName,
                    slug,
                    billingCountry: dto.billingCountry ?? null,
                    websiteUrl: dto.websiteUrl,
                    plan: dto.plan,
                    ownerUserId,
                    signupSource: SignupSource.PLATFORM,
                    actingUserId: actor
                });
                await this.users.createOwner(tx, id, { identityId, email: dto.ownerEmail }, ownerUserId);
                this.emitSetupLink(inserted.tenant, dto.ownerEmail, link, expiresAt, actor);
                return inserted.tenant;
            });
            this.logger.log('Tenant created by a platform admin', { tenantId: tenant.id, slug: tenant.slug, ownerUserId });
            return {
                tenant: tenantResponseMapper.toResponse(tenant),
                owner: { ownerUserId, ownerEmail: dto.ownerEmail, setupLinkExpiresAt: expiresAt }
            };
        } catch (error) {
            await this.kratos.deleteIdentity(identityId).catch(() => {
                this.logger.error('An identity without a tenant was left in Kratos', undefined, { identityId });
            });
            throw error;
        }
    }

    /** `POST /platform/v1/tenants/{id}/resend-setup-link`: a new link, valid 7 days, to the tenant's Owner. */
    async resendSetupLink(tenantId: string, actor: string): Promise<OwnerSetupResponse> {
        const tenant = await this.platformPrisma.tenant.findFirst({ where: { id: tenantId, deletedAt: null } });
        if (!tenant) {
            throw new BaseException('not_found', `Tenant not found: ${tenantId}`, HttpStatus.NOT_FOUND);
        }
        const owner = await this.platformPrisma.user.findFirst({
            where: { tenantId, role: RoleEnum.OWNER, deletedAt: null, disabledAt: null, kratosIdentityId: { not: null } },
            orderBy: { createdAt: 'asc' },
            select: { id: true, email: true, kratosIdentityId: true }
        });
        if (!owner) {
            throw new BaseException('state_conflict', 'This tenant has no Owner a setup link can be sent to', HttpStatus.CONFLICT);
        }
        const { link, expiresAt } = await this.kratos.createRecoveryLink(owner.kratosIdentityId!, SETUP_LINK_LIFETIME);
        await this.tenantContext.runWithContext({ ...this.tenantContext.snapshot(), tenantId }, () =>
            this.prisma.$transaction(async () => this.emitSetupLink(tenant, owner.email, link, expiresAt, actor))
        );
        return { ownerUserId: owner.id, ownerEmail: owner.email, setupLinkExpiresAt: expiresAt };
    }

    private emitSetupLink(tenant: { id: string; name: string }, email: string, setupLink: string, expiresAt: Date, actor: string): void {
        this.txEventEmitter.emitAfterCommit(
            TenantEvents.OWNER_SETUP_LINK_ISSUED,
            new TenantOwnerSetupLinkIssuedEvent(tenant.id, tenant.id, { email, setupLink, expiresAt, companyName: tenant.name }, actor)
        );
    }

    /** One Kratos identity belongs to one tenant, so any live member's address is taken, not only an Owner's. */
    private async assertOwnerEmailFree(email: string): Promise<void> {
        const member = await this.platformPrisma.user.findFirst({
            where: { email: { equals: email, mode: 'insensitive' }, deletedAt: null, status: { not: 'invited' } },
            select: { id: true }
        });
        if (member) {
            throw ownerEmailInUse();
        }
    }

    /** `GET /platform/v1/tenants` (v5.3 API §3.17): every tenant, across tenants — the platform role bypasses row-level security. */
    async list(query: ListQueryDto): Promise<CursorPage<TenantResponse>> {
        return cursorPage(this.platformPrisma.tenant, { deletedAt: null }, query, (row) => tenantResponseMapper.toResponse(row));
    }

    /** `GET /platform/v1/tenants/{id}`. */
    async findOne(id: string): Promise<TenantResponse> {
        const tenant = await this.platformPrisma.tenant.findFirst({ where: { id, deletedAt: null } });
        if (!tenant) {
            throw new BaseException('not_found', `Tenant not found: ${id}`, HttpStatus.NOT_FOUND);
        }
        return tenantResponseMapper.toResponse(tenant);
    }
}

const ownerEmailInUse = (): BaseException =>
    new BaseException('owner_email_in_use', 'This email already has an account', HttpStatus.CONFLICT, 'owner_email');
