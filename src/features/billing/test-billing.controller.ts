import { BadRequestException, Body, Controller, Get, Post, Query, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiBody, ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import Stripe from 'stripe';

import { TenantContextService } from '@common/tenant-aware/tenant-context.service';
import { BillingPlanEnum } from '@common/enums/billing.enum';
import { DatabaseService } from '@app/database/database.service';

import { PlanStripeSyncService } from './plan-stripe-sync.service';
import { BillingService } from './billing.service';
import { PlanService } from './plan.service';
import { PaymentStatusEscalationService } from './payment-status-escalation.service';
import { TrialLifecycleService } from './trial-lifecycle.service';

@ApiTags('Testing')
@ApiBearerAuth()
@Controller('test')
export class TestBillingController {
    constructor(
        private readonly prisma: DatabaseService,
        private readonly planSyncService: PlanStripeSyncService,
        private readonly billingService: BillingService,
        private readonly planService: PlanService,
        private readonly paymentStatusEscalationService: PaymentStatusEscalationService,
        private readonly trialLifecycleService: TrialLifecycleService,
        private readonly tenantContext: TenantContextService
    ) {}

    @Post('stripe/checkout-session')
    @ApiBody({
        schema: {
            type: 'object',
            required: ['plan'],
            properties: {
                plan: {
                    type: 'string',
                    enum: Object.values(BillingPlanEnum),
                    example: Object.values(BillingPlanEnum)[0]
                },
                couponCode: { type: 'string', nullable: true, example: 'PROMO_CODE' }
            },
            additionalProperties: false
        }
    })
    async createRealStripeCheckoutSession(@Req() req: Request, @Body() body: { plan: BillingPlanEnum; couponCode?: string }) {
        const tenantId = this.requireTenantId();

        const bodyObj = this.ensureObjectBody(body);
        this.ensurePlanId(bodyObj.plan);

        const couponCode = typeof bodyObj.couponCode === 'string' ? bodyObj.couponCode : undefined;
        const result = await this.billingService.subscriptionCheckout(bodyObj.plan as BillingPlanEnum, couponCode);
        return {
            tenantId,
            ...result
        };
    }

    @Get('billing/subscription')
    async getBillingSubscription(@Req() req: Request) {
        const tenantId = this.requireTenantId();
        const status = await this.billingService.getCurrentSubscription();
        return { tenantId, ...status };
    }

    // The global TenantAccessGuard applies here like on any tenant route.
    @Get('protected/payment-required')
    async paymentRequiredGuardProbe(@Req() req: Request) {
        const tenantId = this.requireTenantId();
        return {
            tenantId,
            ok: true,
            message: 'TenantAccessGuard allowed the request.'
        };
    }

    private ensureObjectBody(body: unknown, errorMessage = 'Request body is required'): Record<string, unknown> {
        if (!body || typeof body !== 'object') {
            throw new BadRequestException(errorMessage);
        }
        return body as Record<string, unknown>;
    }

    private ensurePlanId(value: unknown): void {
        if (typeof value !== 'string' || !Object.values(BillingPlanEnum).includes(value as BillingPlanEnum)) {
            throw new BadRequestException(`planId is required and must be one of: ${Object.values(BillingPlanEnum).join(', ')}`);
        }
    }

    private requireTenantId(): string {
        const tenantId = this.tenantContext.getTenantId();

        if (!tenantId) {
            throw new BadRequestException('tenant-id header is required');
        }

        return tenantId;
    }

    @Get('tenant/payment-status')
    async getTenantPaymentStatus(@Req() req: Request) {
        const tenantId = this.requireTenantId();

        const tenant = await this.prisma.tenant.findUnique({
            where: { id: tenantId }
        });

        if (!tenant) {
            return {
                tenantId,
                found: false
            };
        }

        return {
            tenantId,
            found: true,
            status: tenant.status,
            paymentStatus: tenant.paymentStatus,
            paymentStatusChangedAt: tenant.paymentStatusChangedAt?.toISOString() ?? null
        };
    }

    @Get('billing/entity')
    async getBillingEntity(@Req() req: Request) {
        const tenantId = this.requireTenantId();

        const billing = await this.prisma.billing.findUnique({
            where: { tenantId }
        });

        if (!billing) {
            return {
                tenantId,
                found: false
            };
        }

        return {
            tenantId,
            found: true,
            id: billing.id,
            plan: billing.plan,
            subscriptionStatus: billing.status,
            stripeCustomerId: billing.stripeCustomerId ?? null,
            stripeSubscriptionId: billing.stripeSubscriptionId ?? null,
            stripeTransactionId: billing.stripeTransactionId ?? null,
            pendingDowngradePlan: billing.pendingDowngradePlan ?? null,
            downgradeScheduledAt: billing.downgradeScheduledAt?.toISOString() ?? null,
            cancellationReason: billing.cancellationReason ?? null,
            cancellationRequestedAt: billing.cancellationRequestedAt?.toISOString() ?? null,
            cancellationEffectiveAt: billing.cancellationEffectiveAt?.toISOString() ?? null
        };
    }

    @Get('billing/events')
    async getRecentBillingEvents(@Req() req: Request, @Query('limit') limitRaw?: string) {
        const tenantId = this.requireTenantId();

        const requested = Number(limitRaw);
        const limit = Number.isFinite(requested) && requested > 0 ? Math.min(100, Math.floor(requested)) : 20;

        const events = await this.prisma.billingEvent.findMany({
            where: { tenantId },
            orderBy: { timestamp: 'desc' },
            take: limit
        });

        return {
            tenantId,
            limit,
            events: events.map((e) => ({
                id: e.id,
                eventType: e.eventType,
                metricName: e.metricName ?? null,
                increment: e.increment ?? null,
                timestamp: e.timestamp?.toISOString() ?? null,
                metadata: e.metadata ?? null
            }))
        };
    }

    @Get('health')
    health() {
        return {
            status: 'ok',
            port: 5001,
            time: new Date().toISOString()
        };
    }

    @Post('sync-stripe')
    async syncStripe() {
        await this.planSyncService.syncFromStripe();
        return { message: 'Stripe plans synced!' };
    }

    @Get('check-plans')
    async checkPlans() {
        const plans = await this.planService.getPublicPlansCached();
        return {
            count: plans.length,
            plans: plans.map((p) => ({
                id: p.id,
                name: p.name,
                stripePriceId: p.stripePriceId,
                isActive: p.isActive
            }))
        };
    }

    @Post('plans/seed-manual')
    @ApiBody({
        schema: {
            type: 'object',
            properties: {
                name: { type: 'string', example: 'Manual Dev Plan' }
            },
            additionalProperties: false
        }
    })
    async seedManualPlan(@Body() body: { name?: string }) {
        const tenantId = this.tenantContext.getTenantId();

        if (!tenantId) {
            throw new BadRequestException('tenant-id header is required');
        }

        const bodyObj = (body ?? {}) as Record<string, unknown>;

        const saved = await this.planService.create({
            name:
                typeof bodyObj.name === 'string' && (bodyObj.name as string).trim().length > 0 ? (bodyObj.name as string).trim() : 'Manual Dev Plan',
            tenantId,
            manualInvoicing: true,
            isActive: true
        });

        return {
            ok: true,
            tenantId,
            planId: saved.id,
            cap: saved.cap
        };
    }

    @Post('test-stripe-connection')
    async testStripe() {
        const stripe = new Stripe(process.env.STRIPE_SECRET_KEY!, {
            apiVersion: '2026-02-25.clover'
        });

        const customers = await stripe.customers.list({ limit: 1 });

        return {
            connected: true,
            customerCount: customers.data.length,
            defaultCurrency: customers.data[0]?.currency || 'usd'
        };
    }

    @Post('jobs/run-payment-status-escalation')
    async runPaymentStatusEscalation() {
        await this.paymentStatusEscalationService.runEscalation();
        return {
            ok: true,
            message: 'Payment status escalation executed'
        };
    }

    @Post('jobs/run-trial-lifecycle')
    async runTrialLifecycle() {
        await this.trialLifecycleService.runDailyLifecycle();
        return {
            ok: true,
            message: 'Trial lifecycle executed'
        };
    }
}
