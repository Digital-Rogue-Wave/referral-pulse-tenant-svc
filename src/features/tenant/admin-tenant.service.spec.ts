import { HttpStatus } from '@nestjs/common';
import { mock, MockProxy } from 'jest-mock-extended';

import { DatabaseService } from '@app/database/database.service';
import { PrivilegedDatabaseService } from '@app/database/privileged-database.service';
import { TransactionEventEmitterService } from '@common/events/transaction-event-emitter.service';
import { AppLoggerService } from '@common/logging/app-logger.service';
import { BaseException } from '@common/exceptions/base.exceptions';
import { KratosService } from '@common/auth/kratos.service';
import { TenantContextService } from '@common/tenant-aware/tenant-context.service';
import { BillingPlanEnum } from '@common/enums/billing.enum';

import { UsersService } from '../users/users.service';
import { AdminTenantService } from './admin-tenant.service';
import { TenantService } from './tenant.service';

/** v5.5 US1.1.7: a Super Admin creates a client tenant; its Owner is a member at once and sets a password by link. */
describe('AdminTenantService — tenant provisioning by a platform admin', () => {
    const tx = { marker: 'tx' };
    const now = new Date('2026-12-12T00:00:00Z');
    const expiresAt = new Date('2026-12-19T00:00:00Z');
    const LINK = 'https://auth.refrev.io/self-service/recovery?token=secret-link';
    let service: AdminTenantService;
    let tenants: MockProxy<TenantService>;
    let users: MockProxy<UsersService>;
    let kratos: MockProxy<KratosService>;
    let events: MockProxy<TransactionEventEmitterService>;
    let platform: { tenant: { findFirst: jest.Mock }; user: { findFirst: jest.Mock } };

    beforeEach(() => {
        const prisma = mock<DatabaseService>();
        (prisma as unknown as { $transaction: jest.Mock }).$transaction = jest.fn(async (fn: (client: unknown) => Promise<unknown>) => fn(tx));
        tenants = mock<TenantService>();
        users = mock<UsersService>();
        kratos = mock<KratosService>();
        events = mock<TransactionEventEmitterService>();
        platform = { tenant: { findFirst: jest.fn() }, user: { findFirst: jest.fn().mockResolvedValue(null) } };
        tenants.freeSlug.mockResolvedValue('acme');
        tenants.insertTenant.mockImplementation(async (_tx, params) => ({
            tenant: { id: params.id, name: params.name, slug: params.slug, status: 'active', createdAt: now, updatedAt: now } as never
        }));
        kratos.createIdentityForSetup.mockResolvedValue('kratos-9');
        kratos.createRecoveryLink.mockResolvedValue({ link: LINK, expiresAt });
        kratos.deleteIdentity.mockResolvedValue(undefined as never);
        const context = { snapshot: () => ({}), runWithContext: (_: unknown, work: () => Promise<unknown>) => work() };
        service = new AdminTenantService(
            prisma,
            platform as unknown as PrivilegedDatabaseService,
            tenants,
            users,
            kratos,
            context as unknown as TenantContextService,
            events,
            mock<AppLoggerService>()
        );
    });

    const body = { companyName: 'Acme', ownerEmail: 'owner@acme.com' };

    it('creates the tenant and its Owner in one transaction, with the user id the tenant announces', async () => {
        const result = await service.create({ ...body, billingCountry: 'DE', websiteUrl: 'https://acme.com' }, 'admin-1');

        const [insertTx, inserted] = tenants.insertTenant.mock.calls[0]!;
        expect(insertTx).toBe(tx);
        expect(inserted).toMatchObject({ name: 'Acme', slug: 'acme', signupSource: 'platform', actingUserId: 'admin-1' });
        expect(users.createOwner).toHaveBeenCalledWith(tx, inserted.id, { identityId: 'kratos-9', email: 'owner@acme.com' }, inserted.ownerUserId);
        expect(result.tenant).toMatchObject({ id: inserted.id, name: 'Acme', slug: 'acme' });
        expect(result.owner).toEqual({ ownerUserId: inserted.ownerUserId, ownerEmail: 'owner@acme.com', setupLinkExpiresAt: expiresAt });
    });

    it('sends the 7-day link by email only: never in the answer', async () => {
        const result = await service.create(body, 'admin-1');

        expect(kratos.createRecoveryLink).toHaveBeenCalledWith('kratos-9', '168h');
        expect(JSON.stringify(result)).not.toContain('secret-link');
        expect(events.emitAfterCommit).toHaveBeenCalledWith(
            'tenant.owner_setup_link_issued',
            expect.objectContaining({ recipient: { email: 'owner@acme.com', setupLink: LINK, expiresAt, companyName: 'Acme' } })
        );
    });

    it('passes the plan on, and no billing country is left for Stripe or Settings', async () => {
        await service.create({ ...body, plan: BillingPlanEnum.GROW }, 'admin-1');

        expect(tenants.insertTenant.mock.calls[0]![1]).toMatchObject({ name: 'Acme', plan: 'grow', billingCountry: null });
    });

    it('refuses an email that is a member of a tenant, or has an identity, with 409 owner_email_in_use', async () => {
        platform.user.findFirst.mockResolvedValueOnce({ id: 'u1' });
        await expect(service.create(body, 'admin-1')).rejects.toMatchObject({ code: 'owner_email_in_use', status: HttpStatus.CONFLICT });
        expect(kratos.createIdentityForSetup).not.toHaveBeenCalled();

        kratos.createIdentityForSetup.mockResolvedValueOnce(null);
        await expect(service.create(body, 'admin-1')).rejects.toMatchObject({ code: 'owner_email_in_use' });
        expect(tenants.insertTenant).not.toHaveBeenCalled();
        expect(kratos.deleteIdentity).not.toHaveBeenCalled();
    });

    it('removes the identity again when the tenant could not be written', async () => {
        tenants.insertTenant.mockRejectedValue(new Error('database down'));

        await expect(service.create(body, 'admin-1')).rejects.toThrow('database down');
        expect(kratos.deleteIdentity).toHaveBeenCalledWith('kratos-9');
    });

    it('creates nothing when the slug is taken', async () => {
        tenants.freeSlug.mockRejectedValue(new BaseException('duplicate_resource', 'Slug "acme" is already in use', HttpStatus.CONFLICT, 'slug'));

        await expect(service.create({ ...body, slug: 'acme' }, 'admin-1')).rejects.toMatchObject({ status: HttpStatus.CONFLICT });
        expect(kratos.createIdentityForSetup).not.toHaveBeenCalled();
        expect(tenants.insertTenant).not.toHaveBeenCalled();
    });

    it('sends the Owner a new link on request', async () => {
        platform.tenant.findFirst.mockResolvedValue({ id: 't1', name: 'Acme' });
        platform.user.findFirst.mockResolvedValue({ id: 'u1', email: 'owner@acme.com', kratosIdentityId: 'kratos-9' });

        await expect(service.resendSetupLink('t1', 'admin-1')).resolves.toEqual({
            ownerUserId: 'u1',
            ownerEmail: 'owner@acme.com',
            setupLinkExpiresAt: expiresAt
        });
        expect(events.emitAfterCommit).toHaveBeenCalledWith('tenant.owner_setup_link_issued', expect.objectContaining({ tenantId: 't1' }));
    });

    it('answers 404 for an unknown tenant and 409 for one whose Owner has no identity', async () => {
        platform.tenant.findFirst.mockResolvedValueOnce(null);
        await expect(service.resendSetupLink('nope', 'admin-1')).rejects.toMatchObject({ status: HttpStatus.NOT_FOUND });

        platform.tenant.findFirst.mockResolvedValueOnce({ id: 't1', name: 'Acme' });
        await expect(service.resendSetupLink('t1', 'admin-1')).rejects.toMatchObject({ status: HttpStatus.CONFLICT });
        expect(kratos.createRecoveryLink).not.toHaveBeenCalled();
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
            mock<UsersService>(),
            mock<KratosService>(),
            mock<TenantContextService>(),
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
