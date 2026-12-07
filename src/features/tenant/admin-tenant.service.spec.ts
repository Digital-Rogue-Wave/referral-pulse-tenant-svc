import { HttpStatus } from '@nestjs/common';
import { mock, MockProxy } from 'jest-mock-extended';

import { DatabaseService } from '@app/database/database.service';
import { PrivilegedDatabaseService } from '@app/database/privileged-database.service';
import { TransactionEventEmitterService } from '@common/events/transaction-event-emitter.service';
import { AppLoggerService } from '@common/logging/app-logger.service';
import { BaseException } from '@common/exceptions/base.exceptions';
import { RoleEnum } from '@common/enums/role.enum';
import { BillingPlanEnum } from '@common/enums/billing.enum';

import { InvitationService } from '../invitation/invitation.service';
import { AdminTenantService } from './admin-tenant.service';
import { TenantService } from './tenant.service';

/** US1.1.1: a Super Admin creates a client tenant from the platform console and invites its Owner. */
describe('AdminTenantService.create — tenant provisioning by a platform admin', () => {
    const tx = { marker: 'tx' };
    const now = new Date('2026-11-09T00:00:00Z');
    let service: AdminTenantService;
    let tenants: MockProxy<TenantService>;
    let invitations: MockProxy<InvitationService>;
    let events: MockProxy<TransactionEventEmitterService>;

    beforeEach(() => {
        const prisma = mock<DatabaseService>();
        (prisma as unknown as { $transaction: jest.Mock }).$transaction = jest.fn(async (fn: (client: unknown) => Promise<unknown>) => fn(tx));
        tenants = mock<TenantService>();
        invitations = mock<InvitationService>();
        events = mock<TransactionEventEmitterService>();
        tenants.freeSlug.mockResolvedValue('acme');
        tenants.insertTenant.mockImplementation(async (_tx, params) => ({
            tenant: { id: params.id, name: params.name, slug: params.slug, status: 'active', createdAt: now, updatedAt: now } as never
        }));
        invitations.issue.mockImplementation(
            async (_tx, params) =>
                ({
                    id: 'inv-1',
                    tenantId: params.tenantId,
                    email: params.email,
                    role: params.role,
                    status: 'pending',
                    tokenHash: 'hash',
                    expiresAt: now,
                    createdAt: now
                }) as never
        );
        service = new AdminTenantService(prisma, mock<PrivilegedDatabaseService>(), tenants, invitations, events, mock<AppLoggerService>());
    });

    it('creates the tenant from the platform with an OWNER invitation in one transaction, the invited Owner keeping the announced user id', async () => {
        const result = await service.create(
            { companyName: 'Acme', ownerEmail: 'owner@acme.com', billingCountry: 'DE', websiteUrl: 'https://acme.com' },
            'admin-1'
        );

        const [insertTx, inserted] = tenants.insertTenant.mock.calls[0]!;
        expect(insertTx).toBe(tx);
        expect(inserted).toMatchObject({
            name: 'Acme',
            slug: 'acme',
            websiteUrl: 'https://acme.com',
            signupSource: 'platform',
            actingUserId: 'admin-1'
        });
        expect(invitations.issue).toHaveBeenCalledWith(tx, {
            tenantId: inserted.id,
            email: 'owner@acme.com',
            role: RoleEnum.OWNER,
            actingUserId: 'admin-1',
            invitedUserId: inserted.ownerUserId
        });
        expect(result.tenant).toMatchObject({ id: inserted.id, name: 'Acme', slug: 'acme' });
        expect(result.ownerInvitation).toMatchObject({ email: 'owner@acme.com', role: RoleEnum.OWNER, status: 'pending' });
    });

    it('takes the v5.3 body: the plan is passed on, and no billing country is left for Stripe or Settings', async () => {
        await service.create({ companyName: 'Acme', ownerEmail: 'owner@acme.com', plan: BillingPlanEnum.GROW }, 'admin-1');

        const [, inserted] = tenants.insertTenant.mock.calls[0]!;
        expect(inserted).toMatchObject({ name: 'Acme', plan: 'grow', billingCountry: null });
    });

    it('writes nothing when the slug is taken', async () => {
        tenants.freeSlug.mockRejectedValue(new BaseException('duplicate_resource', 'Slug "acme" is already in use', HttpStatus.CONFLICT, 'slug'));

        await expect(
            service.create({ companyName: 'Acme', slug: 'acme', ownerEmail: 'owner@acme.com', billingCountry: 'DE' }, 'admin-1')
        ).rejects.toMatchObject({
            status: HttpStatus.CONFLICT
        });
        expect(tenants.insertTenant).not.toHaveBeenCalled();
        expect(invitations.issue).not.toHaveBeenCalled();
    });
});

/** v5.3 API §3.17: `GET /platform/v1/tenants` and `GET /platform/v1/tenants/{id}`, across tenants. */
describe('AdminTenantService — platform tenant reads', () => {
    const now = new Date('2026-12-06T00:00:00Z');
    const row = (id: string) => ({ id, name: `Tenant ${id}`, slug: id, status: 'active', createdAt: now, updatedAt: now, deletedAt: null });
    let platformPrisma: { tenant: { findMany: jest.Mock; findFirst: jest.Mock } };
    let service: AdminTenantService;

    beforeEach(() => {
        platformPrisma = { tenant: { findMany: jest.fn(), findFirst: jest.fn() } };
        service = new AdminTenantService(
            mock<DatabaseService>(),
            platformPrisma as unknown as PrivilegedDatabaseService,
            mock<TenantService>(),
            mock<InvitationService>(),
            mock<TransactionEventEmitterService>(),
            mock<AppLoggerService>()
        );
    });

    it('lists tenants of every company, newest first, leaving out deleted ones', async () => {
        platformPrisma.tenant.findMany.mockResolvedValue([row('t2'), row('t1')]);

        const page = await service.list({ limit: 20 });

        expect(page.data.map((tenant) => tenant.id)).toEqual(['t2', 't1']);
        expect(platformPrisma.tenant.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { AND: [{ deletedAt: null }, {}] } }));
    });

    it('reads one tenant by id', async () => {
        platformPrisma.tenant.findFirst.mockResolvedValue(row('t1'));

        await expect(service.findOne('t1')).resolves.toMatchObject({ id: 't1', slug: 't1' });
        expect(platformPrisma.tenant.findFirst).toHaveBeenCalledWith({ where: { id: 't1', deletedAt: null } });
    });

    it('answers 404 for an unknown or deleted tenant', async () => {
        platformPrisma.tenant.findFirst.mockResolvedValue(null);

        await expect(service.findOne('nope')).rejects.toMatchObject({ status: HttpStatus.NOT_FOUND });
    });
});
