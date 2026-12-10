import { HttpStatus, Injectable } from '@nestjs/common';
import { ulid } from 'ulid';

import { DatabaseService } from '@app/database/database.service';
import { PrivilegedDatabaseService } from '@app/database/privileged-database.service';
import { BaseException } from '@common/exceptions/base.exceptions';
import { CursorPage, cursorPage, ListQueryDto } from '@common/http-contract/cursor-page';
import { TransactionEventEmitterService } from '@common/events/transaction-event-emitter.service';
import { AppLoggerService } from '@common/logging/app-logger.service';
import { RoleEnum } from '@common/enums/role.enum';
import { invitationResponseMapper } from '@domains/invitation';
import { AdminCreateTenantDto, AdminTenantCreatedResponse, SignupSource, TenantResponse, tenantResponseMapper } from '@domains/tenant';

import { InvitationService } from '../invitation/invitation.service';
import { TenantService } from './tenant.service';

/**
 * Tenant provisioning from the platform console (US1.1.1, Product Spec §4 Super Admin "Tenant provisioning").
 * A Super Admin is never a member of the client's tenant (R-ACT-02), so the tenant is created without an
 * Owner and the client's Owner joins through an OWNER invitation, written in the same transaction.
 */
@Injectable()
export class AdminTenantService {
    constructor(
        private readonly prisma: DatabaseService,
        private readonly platformPrisma: PrivilegedDatabaseService,
        private readonly tenants: TenantService,
        private readonly invitations: InvitationService,
        private readonly txEventEmitter: TransactionEventEmitterService,
        private readonly logger: AppLoggerService
    ) {
        this.logger.setContext(AdminTenantService.name);
    }

    async create(dto: AdminCreateTenantDto, adminUserId: string): Promise<AdminTenantCreatedResponse> {
        const id = ulid();
        const ownerUserId = ulid();
        const slug = await this.tenants.freeSlug(dto.companyName, id, dto.slug);

        const { tenant, invitation } = await this.prisma.$transaction(async (tx) => {
            const inserted = await this.tenants.insertTenant(tx, {
                id,
                name: dto.companyName,
                slug,
                billingCountry: dto.billingCountry ?? null,
                websiteUrl: dto.websiteUrl,
                plan: dto.plan,
                ownerUserId,
                signupSource: SignupSource.PLATFORM,
                actingUserId: adminUserId
            });
            const ownerInvitation = await this.invitations.issue(tx, {
                tenantId: id,
                email: dto.ownerEmail,
                role: RoleEnum.OWNER,
                actingUserId: adminUserId,
                invitedUserId: ownerUserId
            });
            return { tenant: inserted.tenant, invitation: ownerInvitation };
        });

        this.logger.log('Tenant created by a platform admin', { tenantId: tenant.id, slug: tenant.slug, invitationId: invitation.id });
        return { tenant: tenantResponseMapper.toResponse(tenant), ownerInvitation: invitationResponseMapper.toResponse(invitation) };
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
