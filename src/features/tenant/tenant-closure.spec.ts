import { Test, TestingModule } from '@nestjs/testing';
import { HttpException, HttpStatus } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { mock, MockProxy } from 'jest-mock-extended';

import { DatabaseService } from '@app/database/database.service';
import { TenantContextService } from '@common/tenant-aware/tenant-context.service';
import { TransactionEventEmitterService } from '@common/events/transaction-event-emitter.service';
import { AppLoggerService } from '@common/logging/app-logger.service';
import { DateService } from '@common/helper/date.service';
import { KratosService } from '@common/auth/kratos.service';
import { TenantClosingEvent } from '@domains/tenant/events/tenant.events';
import type { IAuthenticatedUser } from '@app/types';

import { SubdomainService } from '../dns/subdomain.service';
import { DnsVerificationService } from '../dns/dns-verification.service';
import { FilesService } from '../files/files.service';
import { UsersService } from '../users/users.service';
import { TenantService } from './tenant.service';
import { WidgetSecretVault } from './widget-secret.vault';

const NOW = new Date('2026-12-07T10:00:00.000Z');
const DAY_MS = 86_400_000;

/** v5.3 Product Spec R-ACT-12 / API §3.17: `POST /v1/tenant/close`, `/close/cancel`, `POST /platform/v1/tenants/{id}/close`. */
describe('TenantService — account closure', () => {
    let service: TenantService;
    let tenants: { findUnique: jest.Mock; update: jest.Mock };
    let kratos: MockProxy<KratosService>;
    let events: MockProxy<TransactionEventEmitterService>;

    const owner: IAuthenticatedUser = { userId: 'usr_1', tenantId: 'ten_1', source: 'dashboard' };
    const staff: IAuthenticatedUser = { userId: 'staff:kratos-ops-1', tenantId: '', identityId: 'kratos-ops-1', source: 'platform' };
    const tenantIn = (status: string) => tenants.findUnique.mockResolvedValue({ id: 'ten_1', status });

    const expectRefused = async (action: Promise<unknown>, status: HttpStatus): Promise<void> => {
        const error = await action.then(
            () => undefined,
            (e: unknown) => e
        );
        expect(error).toBeInstanceOf(HttpException);
        expect((error as HttpException).getStatus()).toBe(status);
    };

    beforeEach(async () => {
        tenants = {
            findUnique: jest.fn(),
            update: jest.fn(async ({ data }: { data: object }) => ({ id: 'ten_1', ...data }))
        };
        const prisma = mock<DatabaseService>();
        Object.assign(prisma, { tenant: tenants, user: { findFirst: jest.fn().mockResolvedValue({ kratosIdentityId: 'kratos-1' }) } });
        (prisma as unknown as { $transaction: jest.Mock }).$transaction = jest.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(prisma));
        kratos = mock<KratosService>();
        kratos.verifyPassword.mockResolvedValue(true);
        events = mock<TransactionEventEmitterService>();
        const context = mock<TenantContextService>();
        context.getTenantId.mockReturnValue('ten_1');
        const dates = mock<DateService>();
        dates.nowMoment.mockImplementation(
            () =>
                ({
                    toDate: () => NOW,
                    add: (days: number) => ({ toDate: () => new Date(NOW.getTime() + days * DAY_MS) })
                }) as never
        );

        const module: TestingModule = await Test.createTestingModule({
            providers: [
                TenantService,
                { provide: DatabaseService, useValue: prisma },
                { provide: TenantContextService, useValue: context },
                { provide: TransactionEventEmitterService, useValue: events },
                { provide: AppLoggerService, useValue: mock<AppLoggerService>() },
                { provide: DateService, useValue: dates },
                { provide: SubdomainService, useValue: mock<SubdomainService>() },
                { provide: DnsVerificationService, useValue: mock<DnsVerificationService>() },
                { provide: FilesService, useValue: mock<FilesService>() },
                { provide: KratosService, useValue: kratos },
                { provide: ConfigService, useValue: mock<ConfigService>() },
                { provide: UsersService, useValue: mock<UsersService>() },
                { provide: WidgetSecretVault, useValue: mock<WidgetSecretVault>() }
            ]
        }).compile();
        service = module.get(TenantService);
    });

    it('closes an active account once the password is confirmed: closing, a 30-day export window, tenant.closing', async () => {
        tenantIn('active');

        const closure = await service.close({ password: 'correct-horse' }, owner);

        const windowEnd = new Date(NOW.getTime() + 30 * DAY_MS);
        expect(kratos.verifyPassword).toHaveBeenCalledWith('kratos-1', 'correct-horse');
        expect(tenants.update).toHaveBeenCalledWith({
            where: { id: 'ten_1' },
            data: { status: 'closing', closingAt: NOW, exportWindowEndsAt: windowEnd }
        });
        expect(closure).toMatchObject({ tenantId: 'ten_1', status: 'closing', exportWindowEndsAt: windowEnd });
        const [name, event] = events.emitAfterCommit.mock.calls[0]!;
        expect(name).toBe('tenant.closing');
        expect(event).toMatchObject({ requestedBy: 'user:usr_1', exportWindowEndsAt: windowEnd });
    });

    it('refuses with 401 and changes nothing when the password is wrong', async () => {
        tenantIn('active');
        kratos.verifyPassword.mockResolvedValue(false);

        await expectRefused(service.close({ password: 'wrong' }, owner), HttpStatus.UNAUTHORIZED);
        expect(tenants.update).not.toHaveBeenCalled();
    });

    it.each(['closing', 'locked', 'suspended'])('refuses to close an account that is %s (409)', async (status) => {
        tenantIn(status);
        await expectRefused(service.close({ password: 'p' }, owner), HttpStatus.CONFLICT);
        expect(tenants.update).not.toHaveBeenCalled();
    });

    it('lets a Super Admin close a tenant on the client request, named as the requester, without a password', async () => {
        tenantIn('active');

        await service.closeAsAdmin('ten_1', staff);

        expect(kratos.verifyPassword).not.toHaveBeenCalled();
        expect((events.emitAfterCommit.mock.calls[0]![1] as TenantClosingEvent).requestedBy).toBe('super_admin:kratos-ops-1');
    });

    it('cancels a closure during the export window: active again, the window cleared', async () => {
        tenantIn('closing');

        const closure = await service.cancelClosure(owner);

        expect(tenants.update).toHaveBeenCalledWith({
            where: { id: 'ten_1' },
            data: { status: 'active', closingAt: null, exportWindowEndsAt: null }
        });
        expect(closure.status).toBe('active');
        expect(events.emitAfterCommit).toHaveBeenCalledWith('tenant.closure_cancelled', expect.objectContaining({ tenantId: 'ten_1' }));
    });

    it('refuses to cancel when the account is not closing (409)', async () => {
        tenantIn('active');
        await expectRefused(service.cancelClosure(owner), HttpStatus.CONFLICT);
    });
});
