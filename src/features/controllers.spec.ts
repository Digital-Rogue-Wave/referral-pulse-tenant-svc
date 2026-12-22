import { NotFoundException } from '@nestjs/common';
import { mock } from 'jest-mock-extended';

import { CurrencyController } from '@common/currency/currency.controller';
import { CurrencyService } from '@common/currency/currency.service';
import { AppLoggerService } from '@common/logging/app-logger.service';
import { DomainMetrics } from '@common/monitoring/domain-metrics.service';
import { TenantContextService } from '@common/tenant-aware/tenant-context.service';
import { DatabaseService } from '@app/database/database.service';
import type { IAuthenticatedUser } from '@app/types';
import { RoleEnum } from '@common/enums/role.enum';

import { ApiKeyController } from './api-key/api-key.controller';
import { ApiKeyService } from './api-key/api-key.service';
import { AuditLogController } from './audit-log/audit-log.controller';
import { AuditLogService } from './audit-log/audit-log.service';
import { BillingController } from './billing/billing.controller';
import { BillingService } from './billing/billing.service';
import { InternalTenantStatusController } from './billing/internal-tenant-status.controller';
import { DataSubjectRequestController } from './compliance/data-subject-request.controller';
import { DataSubjectRequestService } from './compliance/data-subject-request.service';
import { PlanAdminController } from './billing/plan-admin.controller';
import { PlanPublicController } from './billing/plan-public.controller';
import { PlanService } from './billing/plan.service';
import { StripeWebhookService } from './billing/stripe-webhook.service';
import { InvitationController, PublicInvitationController } from './invitation/invitation.controller';
import { InvitationService } from './invitation/invitation.service';
import { AdminTenantController } from './tenant/agnostic/admin-tenant.controller';
import { PlatformTenantController } from './tenant/agnostic/platform-tenant.controller';
import { SignupController } from './tenant/agnostic/signup.controller';
import { SignupService } from './tenant/signup.service';
import { AwareTenantController } from './tenant/aware/aware-tenant.controller';
import { TenantStatsService } from './tenant/aware/tenant-stats.service';
import { TenantService } from './tenant/tenant.service';
import { AdminTenantService } from './tenant/admin-tenant.service';
import { UserNotificationPreferenceController } from './tenant-setting/user-notification-preference.controller';
import { UserNotificationPreferenceService } from './tenant-setting/user-notification-preference.service';
import { OperatorContactController } from './users/operator-contact.controller';
import { OperatorErasureController } from './users/operator-erasure.controller';
import { OperatorErasureService } from './users/operator-erasure.service';
import { UsersController } from './users/users.controller';
import { UsersService } from './users/users.service';
import { WebhooksController } from './webhook/webhooks.controller';

const USER: IAuthenticatedUser = { userId: 'u1', tenantId: 't1', source: 'dashboard' };

/** Calls every listed controller method and expects the named service method to receive the call. */
function expectDelegation(calls: Array<[() => unknown, jest.Mock | unknown]>) {
    for (const [call, target] of calls) {
        call();
        expect(target).toHaveBeenCalled();
    }
}

describe('Controllers delegate to their services', () => {
    it('invitations', () => {
        const service = mock<InvitationService>();
        const controller = new InvitationController(service);
        const publicController = new PublicInvitationController(service);
        expectDelegation([
            [() => controller.create({ email: 'a@b.io', role: RoleEnum.OPERATOR }, USER), service.create],
            [() => controller.findAll({}), service.findAll],
            [() => controller.resend('inv1', USER), service.resend],
            [() => controller.revoke('inv1', USER), service.revoke],
            [() => publicController.getByToken('tok'), service.getByToken],
            [() => publicController.accept('tok', USER), service.accept]
        ]);
    });

    it('API keys', () => {
        const service = mock<ApiKeyService>();
        const controller = new ApiKeyController(service);
        expectDelegation([
            [() => controller.create({ label: 'CI' }, USER), service.create],
            [() => controller.findAll({}), service.findAll],
            [() => controller.findOne('k1'), service.findById],
            [() => controller.update('k1', { label: 'x' }, USER), service.update],
            [() => controller.rotate('k1', USER), service.rotate],
            [() => controller.delete('k1', { reason: 'leak' }, USER), service.delete]
        ]);
    });

    it('billing', () => {
        const service = mock<BillingService>();
        const controller = new BillingController(service, mock<AppLoggerService>());
        expectDelegation([
            [() => controller.getCurrentSubscription(), service.getCurrentSubscription],
            [() => controller.subscriptionCheckout({ plan: 'Starter' } as never), service.subscriptionCheckout],
            [() => controller.listInvoices({}), service.listInvoices],
            [() => controller.createPortalSession(), service.createPortalSession]
        ]);
    });

    it('plans', () => {
        const service = mock<PlanService>();
        const admin = new PlanAdminController(service, mock<AppLoggerService>());
        expectDelegation([
            [() => admin.create({ name: 'x' } as never), service.create],
            [() => admin.listPlans({}), service.findPage],
            [() => admin.findOne('p1'), service.findOne],
            [() => admin.update('p1', {} as never), service.update],
            [() => admin.delete('p1'), service.softDelete],
            [() => new PlanPublicController(service).listPublicPlans(), service.getPublicPlansCached]
        ]);
    });

    it('signup passes the caller IP Traefik forwarded, first hop only', async () => {
        const service = mock<SignupService>();
        const dto = { email: 'ada@acme.io', password: 'p', companyName: 'Acme', websiteUrl: 'https://acme.io' };

        await new SignupController(service).signup(dto, { headers: { 'x-forwarded-for': '203.0.113.7, 10.0.0.2' }, ip: '10.0.0.2' } as never);
        await new SignupController(service).signup(dto, { headers: {}, ip: '10.0.0.3' } as never);

        expect(service.signup.mock.calls.map(([, ip]) => ip)).toEqual(['203.0.113.7', '10.0.0.3']);
    });

    it('tenants (tenant-scoped and platform-admin)', () => {
        const service = mock<TenantService>();
        const stats = mock<TenantStatsService>();
        const aware = new AwareTenantController(service, stats);
        const adminTenants = mock<AdminTenantService>();
        const admin = new AdminTenantController(service);
        const platform = new PlatformTenantController(adminTenants, service);
        expectDelegation([
            [() => aware.checkSubdomain('acme'), service.checkSubdomainAvailability],
            [() => aware.getStats(), stats.getStats],
            [() => aware.getDomainStatus(), service.getDomainStatus],
            [() => aware.getProfile(), service.getProfile],
            [() => aware.verifyCustomDomain(), service.verifyCustomDomain],
            [() => aware.transferOwnership({ newOwnerId: 'u2' }, USER), service.transferOwnership],
            [() => aware.scheduleDeletion({}, USER), service.scheduleDeletion],
            [() => aware.cancelDeletion({}, USER), service.cancelDeletion],
            [() => aware.lock({ reason: 'r', password: 'p' }, USER), service.lock],
            [() => aware.unlock({ password: 'p' }, USER), service.unlock],
            [() => admin.suspend('t2', { reason: 'fraud' }), service.suspend],
            [() => admin.unsuspend('t2'), service.unsuspend],
            [() => admin.lock('t2', { reason: 'r', lockUntil: '2026-10-01T00:00:00Z' }, USER), service.lockAsAdmin],
            [() => admin.unlock('t2', USER), service.unlockAsAdmin],
            [() => platform.list({}), adminTenants.list],
            [() => platform.findOne('t2'), adminTenants.findOne],
            [() => platform.close('t2', USER), service.closeAsAdmin],
            [() => platform.create({ companyName: 'Acme', ownerEmail: 'owner@acme.com' }, USER), adminTenants.create]
        ]);
    });

    it('data-subject requests', () => {
        const service = mock<DataSubjectRequestService>();
        const controller = new DataSubjectRequestController(service);
        expectDelegation([
            [() => controller.submit({ type: 'erasure' } as never, USER), service.create],
            [() => controller.list({}), service.list],
            [() => controller.findOne('dsr1'), service.findOne]
        ]);
    });

    it('users, preferences, audit log, currencies and the Stripe webhook', () => {
        const users = mock<UsersService>();
        const controller = new UsersController(users);
        const preferences = mock<UserNotificationPreferenceService>();
        const prefs = new UserNotificationPreferenceController(preferences);
        const audit = mock<AuditLogService>();
        const currencies = mock<CurrencyService>();
        const currency = new CurrencyController(currencies);
        const webhooks = mock<StripeWebhookService>();
        expectDelegation([
            [() => controller.getMe(USER), users.getMe],
            [() => controller.add({ kratosIdentityId: 'k', role: RoleEnum.VIEWER }, USER), users.addUser],
            [() => controller.findAll({}), users.findAll],
            [() => controller.findOne('u2'), users.findById],
            [() => controller.updateRole('u2', { role: RoleEnum.OPERATOR }, USER), users.updateRole],
            [() => controller.remove('u2', USER), users.disable],
            [() => prefs.findMyPreferences(), preferences.findMyPreferences],
            [() => prefs.updateMyPreferences({} as never), preferences.updateMyPreferences],
            [() => prefs.deleteMyPreferences(), preferences.deleteMyPreferences],
            [() => new AuditLogController(audit).list({}, {} as never), audit.list],
            [() => currency.list(), currencies.catalog],
            [() => currency.createCurrency({} as never), currencies.create],
            [() => currency.updateCurrency('c1', {} as never), currencies.updateById],
            [() => new WebhooksController(webhooks).handleStripeWebhook('sig', { rawBody: Buffer.from('{}') } as never), webhooks.handle]
        ]);
    });
});

describe('Internal endpoints', () => {
    it('operator erasure records the receipt status in the metrics', async () => {
        const erasure = mock<OperatorErasureService>();
        erasure.erase.mockResolvedValue({ status: 'completed' } as never);
        const metrics = mock<DomainMetrics>();
        await new OperatorErasureController(erasure, metrics).eraseOperator({ dsrId: 'd1', userId: 'u1'.padEnd(26, '0') });
        expect(metrics.erasure).toHaveBeenCalledWith('completed');
    });

    it('tenant status is 404 for an unknown tenant, and a tenant without billing reads as on the trial', async () => {
        const prisma = { tenant: { findUnique: jest.fn() }, billing: { findUnique: jest.fn().mockResolvedValue(null) } };
        const controller = new InternalTenantStatusController(prisma as never);

        prisma.tenant.findUnique.mockResolvedValue({ status: 'active', paymentStatus: 'past_due', trialStartedAt: null, trialEndsAt: null });
        await expect(controller.getTenantStatus('t1')).resolves.toMatchObject({
            tenantStatus: 'active',
            paymentStatus: 'past_due',
            plan: 'trial',
            subscriptionStatus: 'none'
        });

        prisma.tenant.findUnique.mockResolvedValue(null);
        await expect(controller.getTenantStatus('nope')).rejects.toBeInstanceOf(NotFoundException);
    });

    describe('operator contacts', () => {
        const row = { id: 'u1', tenantId: 't1', email: 'ada@acme.io', name: 'Ada', role: 'owner' };
        const prisma = { user: { findFirst: jest.fn(), findMany: jest.fn() }, tenant: { findFirst: jest.fn() } };
        const controller = new OperatorContactController(prisma as never);

        it('returns a live operator’s address, never a removed or erased one', async () => {
            prisma.user.findFirst.mockResolvedValueOnce(row).mockResolvedValueOnce(null);

            await expect(controller.contactOf('t1', 'u1')).resolves.toEqual({
                userId: 'u1',
                tenantId: 't1',
                email: 'ada@acme.io',
                name: 'Ada',
                role: 'owner'
            });
            expect(prisma.user.findFirst.mock.calls[0]![0].where).toEqual({ id: 'u1', tenantId: 't1', deletedAt: null, status: 'active' });
            await expect(controller.contactOf('t1', 'gone')).rejects.toBeInstanceOf(NotFoundException);
        });

        it('lists contacts by role, e.g. the Owner for billing mail', async () => {
            prisma.user.findMany.mockResolvedValue([row]);

            await expect(controller.contactsOf('t1', { role: RoleEnum.OWNER })).resolves.toHaveLength(1);
            expect(prisma.user.findMany.mock.calls[0]![0].where).toEqual({ tenantId: 't1', deletedAt: null, status: 'active', role: 'owner' });
        });

        it('gives the brand, and only well-formed locale, https app link and reply-to from the settings', async () => {
            prisma.tenant.findFirst
                .mockResolvedValueOnce({
                    id: 't1',
                    name: 'Acme',
                    status: 'active',
                    setting: { general: { locale: 'de-DE', appUrl: 'https://app.acme.io/referrals', supportEmail: 'help@acme.io' } }
                })
                .mockResolvedValueOnce({
                    id: 't1',
                    name: 'Acme',
                    status: 'active',
                    setting: { general: { locale: 'klingon!', appUrl: 'http://app.acme.io' } }
                })
                .mockResolvedValueOnce(null);

            await expect(controller.profileOf('t1')).resolves.toEqual({
                tenantId: 't1',
                name: 'Acme',
                status: 'active',
                locale: 'de-DE',
                appUrl: 'https://app.acme.io/referrals',
                replyTo: 'help@acme.io'
            });
            await expect(controller.profileOf('t1')).resolves.toMatchObject({ locale: null, appUrl: null, replyTo: null });
            await expect(controller.profileOf('gone')).rejects.toBeInstanceOf(NotFoundException);
        });
    });
});
