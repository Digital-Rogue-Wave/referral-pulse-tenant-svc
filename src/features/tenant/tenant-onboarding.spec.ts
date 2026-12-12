import { Test, TestingModule } from '@nestjs/testing';
import { HttpStatus } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { mock, MockProxy } from 'jest-mock-extended';

import { TenantService } from './tenant.service';
import { DatabaseService } from '@app/database/database.service';
import { TenantContextService } from '@common/tenant-aware/tenant-context.service';
import { TransactionEventEmitterService } from '@common/events/transaction-event-emitter.service';
import { AppLoggerService } from '@common/logging/app-logger.service';
import { DateService } from '@common/helper/date.service';
import { KratosService } from '@common/auth/kratos.service';
import { RecentAuthenticationService } from '@common/auth/recent-authentication.service';
import { BaseException } from '@common/exceptions/base.exceptions';
import { SubdomainService } from '../dns/subdomain.service';
import { DnsVerificationService } from '../dns/dns-verification.service';
import { FilesService } from '../files/files.service';
import { UsersService } from '../users/users.service';
import { BrandLogoService } from './brand-logo.service';
import { WidgetSecretVault } from './widget-secret.vault';

import moment from 'moment';

/**
 * Signup used to create a tenant with no owner user, no role and no Keto grants, and a replayed Kratos
 * web hook created a duplicate tenant. Onboarding now creates tenant + Owner in one transaction and is
 * deduplicated on the Ory identity.
 */
describe('TenantService.create — tenant onboarding', () => {
    let service: TenantService;
    let prisma: MockProxy<DatabaseService>;
    let users: MockProxy<UsersService>;
    let events: MockProxy<TransactionEventEmitterService>;
    let tx: { tenant: { create: jest.Mock }; tenantVerification: { create: jest.Mock }; $queryRaw: jest.Mock };
    const owner = { identityId: 'kratos-1', email: 'ada@acme.io', name: 'Ada' };

    beforeEach(async () => {
        prisma = mock<DatabaseService>();
        users = mock<UsersService>();
        events = mock<TransactionEventEmitterService>();
        tx = {
            tenant: {
                create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => ({ ...data, createdAt: new Date(), updatedAt: new Date() }))
            },
            tenantVerification: { create: jest.fn().mockResolvedValue({ id: 'verif-1' }) },
            // Re-scopes the transaction to the new tenant (row-level security, v5.2 DB Model 0.8).
            $queryRaw: jest.fn().mockResolvedValue([])
        };
        (prisma as unknown as { user: unknown }).user = { findUnique: jest.fn().mockResolvedValue(null) };
        (prisma as unknown as { tenant: unknown }).tenant = { count: jest.fn().mockResolvedValue(0), findUnique: jest.fn() };
        (prisma as unknown as { $transaction: jest.Mock }).$transaction = jest.fn(async (fn: (client: unknown) => Promise<unknown>) => fn(tx));
        users.createOwner.mockResolvedValue({ id: 'user-owner', tenantId: 'x' } as never);
        const dates = mock<DateService>();
        dates.nowMoment.mockImplementation(() => moment());

        const module: TestingModule = await Test.createTestingModule({
            providers: [
                TenantService,
                { provide: DatabaseService, useValue: prisma },
                { provide: TenantContextService, useValue: mock<TenantContextService>() },
                { provide: TransactionEventEmitterService, useValue: events },
                { provide: AppLoggerService, useValue: mock<AppLoggerService>() },
                { provide: DateService, useValue: dates },
                { provide: SubdomainService, useValue: mock<SubdomainService>() },
                { provide: DnsVerificationService, useValue: mock<DnsVerificationService>() },
                { provide: FilesService, useValue: mock<FilesService>() },
                { provide: KratosService, useValue: mock<KratosService>() },
                { provide: ConfigService, useValue: mock<ConfigService>() },
                { provide: RecentAuthenticationService, useValue: mock<RecentAuthenticationService>() },
                { provide: BrandLogoService, useValue: mock<BrandLogoService>() },
                { provide: UsersService, useValue: users },
                {
                    provide: WidgetSecretVault,
                    useValue: {
                        mint: (createdAt: Date) => ({
                            raw: 'a'.repeat(64),
                            stored: { kid: 'kid-1', secret_encrypted: 'sealed-secret', created_at: createdAt }
                        }),
                        toColumn: () => []
                    }
                }
            ]
        }).compile();

        service = module.get(TenantService);
    });

    describe('given an identity with no tenant', () => {
        it('then the tenant and its Owner are created in the same transaction, and tenant.created is emitted', async () => {
            const tenant = await service.create({ name: 'Acme', billingCountry: 'DE' }, owner, { onExisting: 'conflict' });

            expect(prisma.$transaction).toHaveBeenCalledTimes(1);
            // The Owner and the outbox rows that follow belong to the new tenant (row-level security).
            expect(tx.$queryRaw).toHaveBeenCalled();
            expect(tx.tenant.create).toHaveBeenCalledWith({ data: expect.objectContaining({ name: 'Acme', status: 'active' }) });
            expect(users.createOwner).toHaveBeenCalledWith(tx, tenant.id, owner, expect.any(String));
            expect(events.emitAfterCommit).toHaveBeenCalledWith('tenant.created', expect.objectContaining({ tenantId: tenant.id }));
        });

        it('then tenant.created names the Owner by the user id the Owner is written with, and the self-service source (v5.3)', async () => {
            await service.create({ name: 'Acme', websiteUrl: 'https://acme.com' }, owner, { onExisting: 'conflict' });

            const ownerUserId = (users.createOwner as jest.Mock).mock.calls[0][3] as string;
            const { data } = tx.tenant.create.mock.calls[0][0] as { data: { signupSource: string; websiteUrl: string } };
            expect([data.signupSource, data.websiteUrl]).toEqual(['self_service', 'https://acme.com']);
            expect(events.emitAfterCommit).toHaveBeenCalledWith(
                'tenant.created',
                expect.objectContaining({ ownerUserId, signup: { source: 'self_service', websiteUrl: 'https://acme.com' } })
            );
        });

        it('then a taken slug is refused with 409 before anything is written', async () => {
            (prisma.tenant.count as jest.Mock).mockResolvedValue(1);
            const error = await service
                .create({ name: 'Acme', billingCountry: 'DE', slug: 'acme' }, owner, { onExisting: 'conflict' })
                .catch((e: BaseException) => e);
            expect((error as BaseException).getStatus()).toBe(HttpStatus.CONFLICT);
            expect(prisma.$transaction).not.toHaveBeenCalled();
        });

        it('then a second company with the same name still signs up, its slug suffixed with the end of its ULID', async () => {
            (prisma.tenant.count as jest.Mock).mockResolvedValueOnce(1).mockResolvedValueOnce(0);

            await service.create({ name: 'Acme', billingCountry: 'DE' }, owner, { onExisting: 'return' });

            const { data } = tx.tenant.create.mock.calls[0][0] as { data: { id: string; slug: string } };
            expect(data.slug).toBe(`acme-${data.id.slice(-6).toLowerCase()}`);
        });
    });

    describe('given an identity that already owns a tenant', () => {
        beforeEach(() => {
            (prisma.user.findUnique as jest.Mock).mockResolvedValue({ tenantId: 'tenant-existing', deletedAt: null });
            (prisma.tenant.findUnique as jest.Mock).mockResolvedValue({ id: 'tenant-existing', name: 'Acme', slug: 'acme', deletedAt: null });
        });

        it('then a replayed signup hook gets the existing tenant back and nothing is created', async () => {
            const tenant = await service.create({ name: 'Acme', billingCountry: 'DE' }, owner, { onExisting: 'return' });
            expect(tenant.id).toBe('tenant-existing');
            expect(prisma.$transaction).not.toHaveBeenCalled();
        });

        it('then asking for a second tenant is refused with 409', async () => {
            const error = await service
                .create({ name: 'Other', billingCountry: 'DE' }, owner, { onExisting: 'conflict' })
                .catch((e: BaseException) => e);
            expect((error as BaseException).getStatus()).toBe(HttpStatus.CONFLICT);
        });
    });
});
