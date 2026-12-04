import { Controller, Get, HttpCode, HttpStatus, NotFoundException, Param } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiTags } from '@nestjs/swagger';

import { AllowServices } from '@common/auth/require-permission.decorator';
import { ServiceCapability } from '@common/auth/authz/keto-tuples';
import { BillingPlanEnum, PaymentStatusEnum, SubscriptionStatusEnum } from '@common/enums/billing.enum';
import { TenantStatus } from '@domains/tenant/tenant.types';

import { PrivilegedDatabaseService } from '@app/database/privileged-database.service';
import { InternalTenantBillingStatusDto, TenantEntitlementsDto } from '@domains/billing';

import { TenantContextService } from '@common/tenant-aware/tenant-context.service';

import { PlanLimitService } from './plan-limit.service';

@ApiTags('Internal')
@ApiBearerAuth()
@Controller('internal/tenants')
export class InternalTenantStatusController {
    constructor(
        private readonly prisma: PrivilegedDatabaseService,
        private readonly planLimits: PlanLimitService,
        private readonly tenantContext: TenantContextService
    ) {}

    /** Limits, usage and access state — what campaign, ingestion and reward services enforce against. */
    @ApiOkResponse({ type: TenantEntitlementsDto })
    @AllowServices(ServiceCapability.TENANT_ENTITLEMENTS_READ)
    @HttpCode(HttpStatus.OK)
    @Get(':id/entitlements')
    async getEntitlements(@Param('id') tenantId: string): Promise<TenantEntitlementsDto> {
        // A service token carries no tenant: without this, row-level security hides the tenant's billing, plan and
        // counters, and every tenant reads as Free with nothing used.
        this.tenantContext.set('tenantId', tenantId);
        const entitlements = await this.planLimits.entitlementsOf(tenantId);
        if (!entitlements) {
            throw new NotFoundException({ message: `Tenant not found: ${tenantId}`, code: HttpStatus.NOT_FOUND });
        }
        return entitlements;
    }

    @ApiOkResponse({ type: InternalTenantBillingStatusDto })
    @AllowServices(ServiceCapability.TENANT_STATUS_READ)
    @HttpCode(HttpStatus.OK)
    @Get(':id/status')
    async getTenantStatus(@Param('id') tenantId: string): Promise<InternalTenantBillingStatusDto> {
        const tenant = await this.prisma.tenant.findUnique({
            where: { id: tenantId }
        });

        if (!tenant) {
            throw new NotFoundException({
                message: `Tenant not found: ${tenantId}`,
                code: HttpStatus.NOT_FOUND
            });
        }

        const billing = await this.prisma.billing.findUnique({
            where: { tenantId }
        });

        return {
            tenantId,
            tenantStatus: tenant.status as TenantStatus,
            paymentStatus: tenant.paymentStatus as PaymentStatusEnum,
            trialStartedAt: tenant.trialStartedAt ?? null,
            trialEndsAt: tenant.trialEndsAt ?? null,
            plan: (billing?.plan as BillingPlanEnum) ?? BillingPlanEnum.FREE,
            subscriptionStatus: (billing?.status as SubscriptionStatusEnum) ?? SubscriptionStatusEnum.NONE,
            stripeCustomerId: billing?.stripeCustomerId ?? null,
            stripeSubscriptionId: billing?.stripeSubscriptionId ?? null
        };
    }
}
