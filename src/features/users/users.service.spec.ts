import { SessionIndexService } from '@app/features/session/session-index.service';
import { ConfigService } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { HttpStatus } from '@nestjs/common';
import { mock, MockProxy } from 'jest-mock-extended';

import { DatabaseService } from '@app/database/database.service';
import { TenantAwareService } from '@common/tenant-aware/tenant-aware.service';
import { TransactionEventEmitterService } from '@common/events/transaction-event-emitter.service';
import { AppLoggerService } from '@common/logging/app-logger.service';
import { KratosService } from '@common/auth/kratos.service';
import { BaseException } from '@common/exceptions/base.exceptions';
import { hashEmail } from '@common/helper/keyed-hash';
import { RoleEnum } from '@common/enums/role.enum';
import type { IAuthenticatedUser } from '@app/types';

import { UsersService } from './users.service';

type Row = {
    id: string;
    tenantId: string;
    role: RoleEnum;
    kratosIdentityId: string;
    email: string;
    deletedAt: Date | null;
    disabledAt?: Date | null;
};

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

const expectCode = async (action: Promise<unknown>, code: string): Promise<void> => {
    const error = await action.then(
        () => undefined,
        (e: unknown) => e
    );
    expect(error).toBeInstanceOf(BaseException);
    expect((error as BaseException).getStatus()).toBe(HttpStatus.CONFLICT);
    expect((error as BaseException).getCode()).toBe(code);
};

describe('UsersService — tenant membership', () => {
    let service: UsersService;
    let prisma: MockProxy<DatabaseService>;
    let tenantAware: MockProxy<TenantAwareService>;
    let kratos: MockProxy<KratosService>;
    let events: MockProxy<TransactionEventEmitterService>;
    let sessions: MockProxy<SessionIndexService>;
    let rows: Map<string, Row>;
    let tx: {
        $executeRaw: jest.Mock;
        user: { findUnique: jest.Mock; findFirst: jest.Mock; create: jest.Mock; update: jest.Mock; delete: jest.Mock; count: jest.Mock };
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
            $executeRaw: jest.fn().mockResolvedValue(1),
            user: {
                // Active Owners other than `id.not` (the advisory-locked last-Owner check).
                count: jest.fn(
                    async ({ where }: { where: { id: { not: string } } }) =>
                        [...rows.values()].filter((r) => !r.deletedAt && !r.disabledAt && r.role === RoleEnum.OWNER && r.id !== where.id.not).length
                ),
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
            })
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
                { provide: ConfigService, useValue: { getOrThrow: () => 'a'.repeat(64) } },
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
                    emailHash: hashEmail('ada@acme.io', TENANT, 'a'.repeat(64))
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
                data: {
                    tenantId: TENANT,
                    email: 'Bob@Acme.io',
                    emailHash: hashEmail('bob@acme.io', TENANT, 'a'.repeat(64)),
                    role: RoleEnum.OWNER,
                    status: 'invited'
                }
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
    });

    describe('when changing a role', () => {
        it('then an Operator cannot demote another Operator — peers and superiors are out of reach', async () => {
            seed(member('owner', RoleEnum.OWNER), member('o1', RoleEnum.OPERATOR), member('o2', RoleEnum.OPERATOR));
            await expectStatus(service.updateRole(actorAs('o1'), 'o2', { role: RoleEnum.VIEWER }), HttpStatus.FORBIDDEN);
        });

        it('then the last Owner cannot step down (409 last_owner, under the tenant advisory lock)', async () => {
            seed(member('owner', RoleEnum.OWNER));
            await expectCode(service.updateRole(actorAs('owner'), 'owner', { role: RoleEnum.OPERATOR }), 'last_owner');
            expect(tx.$executeRaw).toHaveBeenCalled();
            expect(tx.user.update).not.toHaveBeenCalled();
        });

        it('then an Owner whose only co-Owner is disabled is the last one (409 last_owner)', async () => {
            seed(member('owner', RoleEnum.OWNER), member('co', RoleEnum.OWNER, { disabledAt: new Date() }));
            await expectCode(service.updateRole(actorAs('owner'), 'owner', { role: RoleEnum.OPERATOR }), 'last_owner');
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

    /** v5.3 API §3.17: `DELETE /v1/users/{id}` disables — the row is kept for the audit trail. */
    describe('when disabling a member', () => {
        it('then the row is kept, disabled, sessions revoked and user.disabled emitted', async () => {
            seed(member('owner', RoleEnum.OWNER), member('op', RoleEnum.OPERATOR));

            await service.disable(actorAs('owner'), 'op');

            expect(tx.user.update).toHaveBeenCalledWith({ where: { id: 'op' }, data: { status: 'disabled', disabledAt: expect.any(Date) } });
            expect(tx.user.delete).not.toHaveBeenCalled();
            expect(kratos.revokeSessions).toHaveBeenCalledWith('kratos-op');
            expect(sessions.revokeUser).toHaveBeenCalledWith('op');
            expect(events.emitAfterCommit).toHaveBeenCalledWith('user.disabled', expect.objectContaining({ aggregateId: 'op', tenantId: TENANT }));
            expect(tx.$executeRaw).not.toHaveBeenCalled();
        });

        it('then nobody disables themselves, and nobody below Owner disables an Owner', async () => {
            seed(member('owner', RoleEnum.OWNER), member('op', RoleEnum.OPERATOR));

            await expectStatus(service.disable(actorAs('owner'), 'owner'), HttpStatus.FORBIDDEN);
            await expectStatus(service.disable(actorAs('op'), 'owner'), HttpStatus.FORBIDDEN);
        });

        it('then an Owner disables a co-Owner while they themselves remain', async () => {
            seed(member('owner', RoleEnum.OWNER), member('co', RoleEnum.OWNER));

            await service.disable(actorAs('owner'), 'co');

            expect(tx.$executeRaw).toHaveBeenCalled();
            expect(events.emitAfterCommit).toHaveBeenCalledWith('user.disabled', expect.objectContaining({ aggregateId: 'co' }));
        });

        it('then the last active Owner is never disabled (409 last_owner), e.g. when the acting Owner was disabled meanwhile', async () => {
            seed(member('owner', RoleEnum.OWNER, { disabledAt: new Date() }), member('co', RoleEnum.OWNER));
            // The acting Owner's membership still reads as Owner (the race the advisory lock closes).
            await expectCode(service.disable(actorAs('owner'), 'co'), 'last_owner');
            expect(tx.user.update).not.toHaveBeenCalled();
        });

        it('then a disabled Owner can be enabled again', async () => {
            seed(member('owner', RoleEnum.OWNER), member('co', RoleEnum.OWNER, { disabledAt: new Date() }));

            await service.enable(actorAs('owner'), 'co');

            expect(events.emitAfterCommit).toHaveBeenCalledWith('user.enabled', expect.objectContaining({ aggregateId: 'co' }));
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
