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
import { DsrController } from './compliance/dsr.controller';
import { DsrService } from './compliance/dsr.service';
import { PlanAdminController } from './billing/plan-admin.controller';
import { PlanLimitService } from './billing/plan-limit.service';
import { PlanPublicController } from './billing/plan-public.controller';
import { PlanService } from './billing/plan.service';
import { StripeWebhookService } from './billing/stripe-webhook.service';
import { UsageInternalController } from './billing/usage-internal.controller';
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
        const platform = new PlatformTenantController(adminTenants);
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
            [() => platform.create({ name: 'Acme', ownerEmail: 'owner@acme.com', billingCountry: 'DE' }, USER), adminTenants.create]
        ]);
    });

    it('data-subject requests', () => {
        const service = mock<DsrService>();
        const controller = new DsrController(service);
        expectDelegation([
            [() => controller.submit({ requestType: 'erasure' } as never, USER), service.create],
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
            [() => controller.remove('u2', USER), users.remove],
            [() => prefs.findMyPreferences(), preferences.findMyPreferences],
            [() => prefs.updateMyPreferences({} as never), preferences.updateMyPreferences],
            [() => prefs.deleteMyPreferences(), preferences.deleteMyPreferences],
            [() => new AuditLogController(audit).list({}), audit.list],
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

    it('usage metering is atomic against the plan (increment) and releases on decrement', async () => {
        const planLimits = mock<PlanLimitService>();
        planLimits.consume.mockResolvedValue(3);
        planLimits.release.mockResolvedValue(2);
        const controller = new UsageInternalController(planLimits, mock<TenantContextService>());

        await expect(controller.incrementUsage('t1', { metric: 'email_sends', amount: 1 })).resolves.toMatchObject({
            metric: 'email_sends',
            currentUsage: 3
        });
        await expect(controller.decrementUsage('t1', { metric: 'email_sends' })).resolves.toMatchObject({ currentUsage: 2 });
        expect(planLimits.consume).toHaveBeenCalledWith('t1', 'email_sends', 1);
    });

    it('tenant status and entitlements are 404 for an unknown tenant', async () => {
        const prisma = { tenant: { findUnique: jest.fn() }, billing: { findUnique: jest.fn().mockResolvedValue(null) } };
        const planLimits = mock<PlanLimitService>();
        const controller = new InternalTenantStatusController(prisma as never, planLimits, mock<TenantContextService>());

        prisma.tenant.findUnique.mockResolvedValue({ status: 'active', paymentStatus: 'past_due', trialStartedAt: null, trialEndsAt: null });
        await expect(controller.getTenantStatus('t1')).resolves.toMatchObject({
            tenantStatus: 'active',
            paymentStatus: 'past_due',
            plan: 'Free',
            subscriptionStatus: 'none'
        });

        prisma.tenant.findUnique.mockResolvedValue(null);
        await expect(controller.getTenantStatus('nope')).rejects.toBeInstanceOf(NotFoundException);
        planLimits.entitlementsOf.mockResolvedValue(null);
        await expect(controller.getEntitlements('nope')).rejects.toBeInstanceOf(NotFoundException);
    });

    it('reads the entitlements inside the tenant they are for, so row-level security shows its plan and counters', async () => {
        const planLimits = mock<PlanLimitService>();
        const context = mock<TenantContextService>();
        planLimits.entitlementsOf.mockImplementation(async () => {
            expect(context.set).toHaveBeenCalledWith('tenantId', 't1');
            return { tenantId: 't1', plan: 'Growth' } as never;
        });
        const controller = new InternalTenantStatusController({} as never, planLimits, context);

        await expect(controller.getEntitlements('t1')).resolves.toMatchObject({ plan: 'Growth' });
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
