import { HttpStatus } from '@nestjs/common';
import { mock, MockProxy } from 'jest-mock-extended';

import { PrivilegedDatabaseService } from '@app/database/privileged-database.service';
import { KratosService } from '@common/auth/kratos.service';
import { TransactionEventEmitterService } from '@common/events/transaction-event-emitter.service';
import { AppLoggerService } from '@common/logging/app-logger.service';
import { RedisService } from '@common/redis/redis.service';
import { SignupDto } from '@domains/tenant';
import { UserSigninReminderRequestedEvent } from '@domains/user';

import { SignupService } from './signup.service';
import { TenantService } from './tenant.service';

const SIGNUP: SignupDto = { email: ' Ada@Acme.io ', password: 'long-password', companyName: 'Acme', websiteUrl: 'https://acme.io' };

/** v5.3 API §2 `POST /v1/signup` (Product Spec R-ACT-08). */
describe('SignupService', () => {
    let prisma: { user: { findFirst: jest.Mock }; $transaction: jest.Mock };
    let kratos: MockProxy<KratosService>;
    let tenants: MockProxy<TenantService>;
    let redis: MockProxy<RedisService>;
    let events: MockProxy<TransactionEventEmitterService>;
    let service: SignupService;

    beforeEach(() => {
        prisma = { user: { findFirst: jest.fn().mockResolvedValue(null) }, $transaction: jest.fn(async (fn: () => Promise<void>) => fn()) };
        kratos = mock<KratosService>();
        tenants = mock<TenantService>();
        redis = mock<RedisService>();
        redis.countInWindow.mockResolvedValue(1);
        events = mock<TransactionEventEmitterService>();
        kratos.registerWithPassword.mockResolvedValue({ outcome: 'created', identityId: 'kratos-1' });
        kratos.deleteIdentity.mockResolvedValue();
        tenants.create.mockResolvedValue({ id: 't1' } as never);
        service = new SignupService(prisma as unknown as PrivilegedDatabaseService, kratos, tenants, redis, events, mock<AppLoggerService>(), {
            getOrThrow: () => 'a'.repeat(64)
        } as never);
    });

    it('registers the address in Kratos, then creates the tenant with its website and its Owner', async () => {
        await service.signup(SIGNUP, '203.0.113.7');

        expect(kratos.registerWithPassword).toHaveBeenCalledWith('ada@acme.io', 'long-password', {
            company: { name: 'Acme', website: 'https://acme.io' }
        });
        expect(tenants.create).toHaveBeenCalledWith(
            { name: 'Acme', websiteUrl: 'https://acme.io' },
            { identityId: 'kratos-1', email: 'ada@acme.io', name: null },
            { onExisting: 'return' }
        );
        expect(events.emitAfterCommit).not.toHaveBeenCalled();
    });

    it('sends an existing member a sign-in reminder instead, and registers nothing', async () => {
        prisma.user.findFirst.mockResolvedValue({ id: 'u1', tenantId: 't1' });

        await service.signup(SIGNUP, '203.0.113.7');

        expect(kratos.registerWithPassword).not.toHaveBeenCalled();
        expect(tenants.create).not.toHaveBeenCalled();
        const [name, event] = events.emitAfterCommit.mock.calls[0]!;
        expect(name).toBe('user.signin_reminder_requested');
        expect(event).toBeInstanceOf(UserSigninReminderRequestedEvent);
        expect(event).toMatchObject({ aggregateId: 'u1', tenantId: 't1' });
    });

    it('answers the same for an address Kratos already holds with no membership here: no tenant, no reminder', async () => {
        kratos.registerWithPassword.mockResolvedValue({ outcome: 'exists' });

        await expect(service.signup(SIGNUP, '203.0.113.7')).resolves.toBeUndefined();

        expect(tenants.create).not.toHaveBeenCalled();
        expect(events.emitAfterCommit).not.toHaveBeenCalled();
    });

    it('deletes the new Kratos identity when the tenant cannot be created, so the person can sign up again', async () => {
        tenants.create.mockRejectedValue(new Error('db down'));

        await expect(service.signup(SIGNUP, '203.0.113.7')).rejects.toThrow('db down');

        expect(kratos.deleteIdentity).toHaveBeenCalledWith('kratos-1');
    });

    it('answers 429 past five attempts an hour for one address, keyed by its hash, before touching Kratos', async () => {
        redis.countInWindow.mockImplementation(async (key: string) => (key.startsWith('signup:email:') ? 6 : 1));

        await expect(service.signup(SIGNUP, '203.0.113.7')).rejects.toMatchObject({ status: HttpStatus.TOO_MANY_REQUESTS });

        expect(kratos.registerWithPassword).not.toHaveBeenCalled();
        const keys = redis.countInWindow.mock.calls.map(([key]) => key);
        expect(keys).toContain('signup:ip:203.0.113.7');
        expect(keys.find((key) => key.startsWith('signup:email:'))).toMatch(/^signup:email:[0-9a-f]{64}$/);
    });

    it('answers 429 past twenty attempts an hour from one client', async () => {
        redis.countInWindow.mockImplementation(async (key: string) => (key.startsWith('signup:ip:') ? 21 : 1));

        await expect(service.signup(SIGNUP, '203.0.113.7')).rejects.toMatchObject({ status: HttpStatus.TOO_MANY_REQUESTS });
    });
});
