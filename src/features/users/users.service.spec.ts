import { PlanLimitService } from '@app/features/billing/plan-limit.service';
import { SessionIndexService } from '@app/features/session/session-index.service';
import { LimitExceededException } from '@app/features/billing/exceptions/limit-exceeded.exception';
import { Test, TestingModule } from '@nestjs/testing';
import { HttpStatus } from '@nestjs/common';
import { mock, MockProxy } from 'jest-mock-extended';

import { DatabaseService } from '@app/database/database.service';
import { TenantAwareService } from '@common/tenant-aware/tenant-aware.service';
import { TransactionEventEmitterService } from '@common/events/transaction-event-emitter.service';
import { AppLoggerService } from '@common/logging/app-logger.service';
import { KratosService } from '@common/auth/kratos.service';
import { BaseException } from '@common/exceptions/base.exceptions';
import { hashEmail } from '@common/helper/hashing';
import { RoleEnum } from '@common/enums/role.enum';
import type { IAuthenticatedUser } from '@app/types';

import { UsersService } from './users.service';

type Row = { id: string; tenantId: string; role: RoleEnum; kratosIdentityId: string; email: string; deletedAt: Date | null };

const TENANT = 'tenant-1';
const actorAs = (userId: string): IAuthenticatedUser => ({ userId, tenantId: TENANT, source: 'dashboard' });
const member = (id: string, role: RoleEnum, extra: Partial<Row> = {}): Row => ({
    id,
    tenantId: TENANT,
    role,
    kratosIdentityId: `kratos-${id}`,
    email: `${id}@acme.io`,
    deletedAt: null,
    ...extra
});

const expectStatus = async (action: Promise<unknown>, status: HttpStatus): Promise<void> => {
    const error = await action.then(
        () => undefined,
        (e: unknown) => e
    );
    expect(error).toBeInstanceOf(BaseException);
    expect((error as BaseException).getStatus()).toBe(status);
};

describe('UsersService — tenant membership', () => {
    let service: UsersService;
    let prisma: MockProxy<DatabaseService>;
    let tenantAware: MockProxy<TenantAwareService>;
    let kratos: MockProxy<KratosService>;
    let events: MockProxy<TransactionEventEmitterService>;
    let planLimits: MockProxy<PlanLimitService>;
    let sessions: MockProxy<SessionIndexService>;
    let rows: Map<string, Row>;
    let tx: {
        user: { findUnique: jest.Mock; findFirst: jest.Mock; create: jest.Mock; update: jest.Mock; delete: jest.Mock };
        role: { findUnique: jest.Mock };
        userRole: { deleteMany: jest.Mock; create: jest.Mock };
    };

    beforeEach(async () => {
        rows = new Map();
        prisma = mock<DatabaseService>();
        tenantAware = mock<TenantAwareService>();
        kratos = mock<KratosService>();
        events = mock<TransactionEventEmitterService>();

        tx = {
            user: {
                findUnique: jest.fn(
                    async ({ where }: { where: { kratosIdentityId: string } }) =>
                        [...rows.values()].find((r) => r.kratosIdentityId === where.kratosIdentityId) ?? null
                ),
                // No invited row unless a test puts one there.
                findFirst: jest.fn().mockResolvedValue(null),
                create: jest.fn(async ({ data }: { data: Omit<Row, 'id' | 'deletedAt'> }) => ({ id: 'new-user', deletedAt: null, ...data })),
                update: jest.fn(async ({ where, data }: { where: { id: string }; data: Partial<Row> }) => ({ ...rows.get(where.id)!, ...data })),
                delete: jest.fn()
            },
            role: { findUnique: jest.fn(async ({ where }: { where: { name: string } }) => ({ id: `role-${where.name}` })) },
            userRole: { deleteMany: jest.fn(), create: jest.fn() }
        };
        (prisma as unknown as { $transaction: jest.Mock }).$transaction = jest.fn(async (fn: (client: unknown) => Promise<unknown>) => fn(tx));
        (prisma as unknown as { user: unknown }).user = {
            findFirst: jest.fn(async ({ where }: { where: { id: string } }) => {
                const row = rows.get(where.id);
                return row && !row.deletedAt ? row : null;
            }),
            count: jest.fn(async () => [...rows.values()].filter((r) => !r.deletedAt && r.role === RoleEnum.OWNER).length)
        };
        tenantAware.forModel.mockReturnValue(prisma.user as never);
        kratos.revokeSessions.mockResolvedValue(undefined);

        const module: TestingModule = await Test.createTestingModule({
            providers: [
                UsersService,
                { provide: DatabaseService, useValue: prisma },
                { provide: TenantAwareService, useValue: tenantAware },
                { provide: TransactionEventEmitterService, useValue: events },
                { provide: KratosService, useValue: kratos },
                { provide: AppLoggerService, useValue: mock<AppLoggerService>() },
                { provide: PlanLimitService, useValue: (planLimits = mock<PlanLimitService>()) },
                { provide: SessionIndexService, useValue: (sessions = mock<SessionIndexService>()) }
            ]
        }).compile();

        service = module.get(UsersService);
    });

    const seed = (...members: Row[]): void => members.forEach((m) => rows.set(m.id, m));

    describe('given a brand-new tenant', () => {
        it('then the signing-up identity becomes its Owner, with a hashed email and a role projection, and user.registered is emitted', async () => {
            const owner = await service.createOwner(tx as never, TENANT, { identityId: 'kratos-9', email: 'Ada@Acme.io', name: 'Ada' });

            expect(tx.user.create).toHaveBeenCalledWith({
                data: expect.objectContaining({
                    tenantId: TENANT,
                    kratosIdentityId: 'kratos-9',
                    role: RoleEnum.OWNER,
                    emailHash: hashEmail('ada@acme.io')
                })
            });
            expect(tx.userRole.create).toHaveBeenCalledWith({
                data: expect.objectContaining({ userId: owner.id, roleId: `role-${RoleEnum.OWNER}` })
            });
            expect(events.emitAfterCommit).toHaveBeenCalledWith(
                'user.registered',
                expect.objectContaining({ tenantId: TENANT, role: RoleEnum.OWNER })
            );
        });
    });

    describe('given an invitation (v5.2 DB Model users.status)', () => {
        it('then the invitee is written as an invited user with no Ory identity and no role projection', async () => {
            tx.user.findFirst.mockResolvedValueOnce(null);

            await service.addInvited(tx as never, { tenantId: TENANT, email: 'Bob@Acme.io', role: RoleEnum.OWNER });

            expect(tx.user.create).toHaveBeenCalledWith({
                data: { tenantId: TENANT, email: 'Bob@Acme.io', emailHash: hashEmail('bob@acme.io'), role: RoleEnum.OWNER, status: 'invited' }
            });
            expect(tx.userRole.create).not.toHaveBeenCalled();
            expect(events.emitAfterCommit).not.toHaveBeenCalled();
        });

        it('then an address that is already an active member is refused', async () => {
            tx.user.findFirst.mockResolvedValueOnce({ id: 'u-active', status: 'active', deletedAt: null });

            await expect(service.addInvited(tx as never, { tenantId: TENANT, email: 'bob@acme.io', role: RoleEnum.OPERATOR })).rejects.toMatchObject({
                status: 409
            });
        });

        it('then accepting activates the invited row instead of creating a second user', async () => {
            seed({ id: 'u-invited', tenantId: TENANT, kratosIdentityId: null, role: RoleEnum.OWNER, deletedAt: null } as never);
            tx.user.findFirst.mockResolvedValueOnce({ id: 'u-invited' });

            await service.joinByInvitation(
                tx as never,
                TENANT,
                { identityId: 'kratos-bob', email: 'bob@acme.io', name: 'Bob' },
                RoleEnum.OWNER,
                null
            );

            expect(tx.user.create).not.toHaveBeenCalled();
            expect(tx.user.update).toHaveBeenCalledWith({
                where: { id: 'u-invited' },
                data: expect.objectContaining({ kratosIdentityId: 'kratos-bob', status: 'active', role: RoleEnum.OWNER })
            });
            expect(events.emitAfterCommit).toHaveBeenCalledWith('user.registered', expect.objectContaining({ tenantId: TENANT }));
        });
    });

    describe('given an identity that already belongs to a tenant', () => {
        it('then joining another tenant is refused — one identity, one tenant', async () => {
            seed(member('existing', RoleEnum.VIEWER, { kratosIdentityId: 'kratos-x' }));

            await expectStatus(
                service.joinByInvitation(tx as never, 'tenant-2', { identityId: 'kratos-x', email: 'x@acme.io' }, RoleEnum.VIEWER, null),
                HttpStatus.CONFLICT
            );
            expect(tx.user.create).not.toHaveBeenCalled();
        });

        it('then a previously removed membership frees the identity, and the old row is replaced', async () => {
            seed(member('gone', RoleEnum.VIEWER, { kratosIdentityId: 'kratos-x', deletedAt: new Date() }));

            await service.joinByInvitation(tx as never, 'tenant-2', { identityId: 'kratos-x', email: 'x@acme.io' }, RoleEnum.OPERATOR, null);

            expect(tx.user.delete).toHaveBeenCalledWith({ where: { id: 'gone' } });
            expect(tx.user.create).toHaveBeenCalled();
        });
    });

    describe('when adding a member', () => {
        beforeEach(() => kratos.getIdentity.mockResolvedValue({ id: 'kratos-new', schema_id: 'default', traits: { email: 'new@acme.io' } }));

        it('then an Owner can add another Owner: a tenant may have several (v5.2 R-ACT-01, US1.3.1)', async () => {
            seed(member('owner', RoleEnum.OWNER));

            await service.addUser(actorAs('owner'), { kratosIdentityId: 'kratos-new', role: RoleEnum.OWNER });

            expect(tx.user.create).toHaveBeenCalledWith({ data: expect.objectContaining({ role: RoleEnum.OWNER }) });
        });

        it('then a Viewer cannot grant a role above their own', async () => {
            seed(member('vw', RoleEnum.VIEWER));
            await expectStatus(service.addUser(actorAs('vw'), { kratosIdentityId: 'kratos-new', role: RoleEnum.OPERATOR }), HttpStatus.FORBIDDEN);
        });

        it('then the Owner can add an Operator, taking the email from Ory rather than the request', async () => {
            seed(member('owner', RoleEnum.OWNER));

            await service.addUser(actorAs('owner'), { kratosIdentityId: 'kratos-new', role: RoleEnum.OPERATOR });

            expect(tx.user.create).toHaveBeenCalledWith({ data: expect.objectContaining({ email: 'new@acme.io', role: RoleEnum.OPERATOR }) });
        });

        it('then no member is added once the plan’s seats are all taken', async () => {
            seed(member('owner', RoleEnum.OWNER));
            planLimits.assertSeatAvailable.mockRejectedValue(new LimitExceededException({ metric: 'seats', currentUsage: 5, limit: 5 }));

            await expectStatus(
                service.addUser(actorAs('owner'), { kratosIdentityId: 'kratos-new', role: RoleEnum.OPERATOR }),
                HttpStatus.PAYMENT_REQUIRED
            );
            expect(tx.user.create).not.toHaveBeenCalled();
        });
    });

    describe('when changing a role', () => {
        it('then an Operator cannot demote another Operator — peers and superiors are out of reach', async () => {
            seed(member('owner', RoleEnum.OWNER), member('o1', RoleEnum.OPERATOR), member('o2', RoleEnum.OPERATOR));
            await expectStatus(service.updateRole(actorAs('o1'), 'o2', { role: RoleEnum.VIEWER }), HttpStatus.FORBIDDEN);
        });

        it('then the last Owner cannot step down (409, US1.3.1 AC3)', async () => {
            seed(member('owner', RoleEnum.OWNER));
            await expectStatus(service.updateRole(actorAs('owner'), 'owner', { role: RoleEnum.OPERATOR }), HttpStatus.CONFLICT);
        });

        it('then an Owner can step down while another Owner remains', async () => {
            seed(member('owner', RoleEnum.OWNER), member('co', RoleEnum.OWNER));

            await service.updateRole(actorAs('owner'), 'owner', { role: RoleEnum.OPERATOR });

            expect(tx.user.update).toHaveBeenCalledWith({ where: { id: 'owner' }, data: { role: RoleEnum.OPERATOR } });
        });

        it('then an Owner can make a member an Owner', async () => {
            seed(member('owner', RoleEnum.OWNER), member('op', RoleEnum.OPERATOR));

            await service.updateRole(actorAs('owner'), 'op', { role: RoleEnum.OWNER });

            expect(tx.user.update).toHaveBeenCalledWith({ where: { id: 'op' }, data: { role: RoleEnum.OWNER } });
        });

        it('then nobody but an Owner changes their own role', async () => {
            seed(member('owner', RoleEnum.OWNER), member('op', RoleEnum.OPERATOR));
            await expectStatus(service.updateRole(actorAs('op'), 'op', { role: RoleEnum.VIEWER }), HttpStatus.FORBIDDEN);
        });

        it('then the Owner can move an Operator to Support, replacing the projection and emitting user.role_changed', async () => {
            seed(member('owner', RoleEnum.OWNER), member('op', RoleEnum.OPERATOR));

            await service.updateRole(actorAs('owner'), 'op', { role: RoleEnum.SUPPORT });

            expect(tx.user.update).toHaveBeenCalledWith({ where: { id: 'op' }, data: { role: RoleEnum.SUPPORT } });
            expect(tx.userRole.deleteMany).toHaveBeenCalledWith({ where: { userId: 'op' } });
            expect(events.emitAfterCommit).toHaveBeenCalledWith(
                'user.role_changed',
                expect.objectContaining({ oldRole: RoleEnum.OPERATOR, newRole: RoleEnum.SUPPORT })
            );
        });
    });

    describe('when the caller reads /users/me (v5.2 API §3.17)', () => {
        it('then a member gets id, email, role, perms and their tenant', async () => {
            seed(member('op', RoleEnum.OPERATOR));
            (prisma as unknown as { tenant: unknown }).tenant = {
                findUnique: jest.fn().mockResolvedValue({ id: TENANT, name: 'Acme', slug: 'acme' })
            };

            const me = await service.getMe({ ...actorAs('op'), perms: ['users:read'] });

            expect(me).toEqual({
                id: 'op',
                email: 'op@acme.io',
                name: null,
                role: RoleEnum.OPERATOR,
                perms: ['users:read'],
                tenant: { id: TENANT, name: 'Acme', slug: 'acme' }
            });
        });

        it('then a token with no tenant (an invitee) gets its email and nothing of any tenant', async () => {
            const me = await service.getMe({ userId: '', tenantId: '', email: 'invitee@acme.test', source: 'dashboard' });

            expect(me).toEqual({ id: null, email: 'invitee@acme.test', name: null, role: null, perms: [], tenant: null });
            expect(prisma.user.findFirst).not.toHaveBeenCalled();
        });
    });

    describe('when removing a member', () => {
        it('then the member is disabled, their role projection cleared, sessions revoked and user.removed emitted', async () => {
            seed(member('owner', RoleEnum.OWNER), member('op', RoleEnum.OPERATOR));

            await service.remove(actorAs('owner'), 'op');

            expect(tx.user.update).toHaveBeenCalledWith({ where: { id: 'op' }, data: { status: 'disabled', deletedAt: expect.any(Date) } });
            expect(tx.userRole.deleteMany).toHaveBeenCalledWith({ where: { userId: 'op' } });
            expect(kratos.revokeSessions).toHaveBeenCalledWith('kratos-op');
            expect(sessions.revokeUser).toHaveBeenCalledWith('op');
            expect(events.emitAfterCommit).toHaveBeenCalledWith('user.removed', expect.objectContaining({ aggregateId: 'op', tenantId: TENANT }));
        });

        /**
         * Owner is the only privileged role since R-ACT-01, so "the last privileged member" and "the
         * Owner" are now the same person — and RoleGrantPolicy already puts them out of reach, from
         * both directions. `remove()`'s `state_conflict` branch is defensive and unreachable through
         * the policy; it predates this change and is left alone.
         */
        it('then the Owner cannot be removed, by themselves or by anyone else', async () => {
            seed(member('owner', RoleEnum.OWNER), member('op', RoleEnum.OPERATOR));

            await expectStatus(service.remove(actorAs('owner'), 'owner'), HttpStatus.FORBIDDEN);
            await expectStatus(service.remove(actorAs('op'), 'owner'), HttpStatus.FORBIDDEN);
        });
    });

    describe('when transferring ownership', () => {
        it('then only the Owner may do it', async () => {
            seed(member('owner', RoleEnum.OWNER), member('op', RoleEnum.OPERATOR));
            await expectStatus(service.transferOwnership(actorAs('op'), 'owner'), HttpStatus.FORBIDDEN);
        });

        it('then the new Owner is promoted and the old Owner becomes an Operator in one transaction', async () => {
            seed(member('owner', RoleEnum.OWNER), member('op', RoleEnum.OPERATOR));

            await service.transferOwnership(actorAs('owner'), 'op');

            expect(prisma.$transaction).toHaveBeenCalledTimes(1);
            expect(tx.user.update).toHaveBeenCalledWith({ where: { id: 'op' }, data: { role: RoleEnum.OWNER } });
            expect(tx.user.update).toHaveBeenCalledWith({ where: { id: 'owner' }, data: { role: RoleEnum.OPERATOR } });
        });
    });
});
