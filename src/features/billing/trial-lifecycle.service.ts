import { Injectable } from '@nestjs/common';

import type { Tenant, Billing } from '@prisma-gen/generated/client';
import { PlanState, TenantStatus } from '@domains/tenant/tenant.types';
import { BillingPlanEnum, LIVE_SUBSCRIPTION_STATUSES, SubscriptionStatusEnum } from '@common/enums/billing.enum';

import { PrivilegedDatabaseService } from '@app/database/privileged-database.service';
import { AppLoggerService } from '@common/logging/app-logger.service';
import { RedisService } from '@common/redis/redis.service';
import { TransactionEventEmitterService } from '@common/events/transaction-event-emitter.service';

import { BillingEvents, TrialReminderEvent, TrialExpiredEvent, SubscriptionChangedEvent } from '@domains/billing';
import { PlanStateService } from './plan-state.service';
import { tenantMirrorOf } from './tenant-billing-mirror';

@Injectable()
export class TrialLifecycleService {
    private static readonly REMINDER_DAYS = [3, 1];
    private static readonly DEDUP_TTL_SECONDS = 45 * 24 * 60 * 60;

    constructor(
        private readonly prisma: PrivilegedDatabaseService,
        private readonly logger: AppLoggerService,
        private readonly redis: RedisService,
        private readonly txEventEmitter: TransactionEventEmitterService,
        private readonly planState: PlanStateService
    ) {
        this.logger.setContext(TrialLifecycleService.name);
    }

    async runDailyLifecycle(now = new Date()): Promise<void> {
        const tenants = await this.prisma.tenant.findMany({
            where: {
                status: TenantStatus.ACTIVE,
                // v5.3: an expired trial is kept as `trial_locked`, not by clearing trial_ends_at (now NOT NULL).
                planState: { not: PlanState.TRIAL_LOCKED },
                deletedAt: null
            }
        });

        for (const tenant of tenants) {
            const trialEndsAt = tenant.trialEndsAt;
            const msRemaining = trialEndsAt.getTime() - now.getTime();

            if (msRemaining <= 0) {
                await this.handleTrialExpired(tenant, now);
                continue;
            }

            const daysRemaining = Math.ceil(msRemaining / (1000 * 60 * 60 * 24));

            if (TrialLifecycleService.REMINDER_DAYS.includes(daysRemaining)) {
                await this.handleTrialReminder(tenant.id, trialEndsAt, daysRemaining, now);
            }
        }
    }

    private async handleTrialReminder(tenantId: string, trialEndsAt: Date, daysRemaining: number, now: Date): Promise<void> {
        const dedupKey = `${tenantId}:dedup:trial-reminder-${String(daysRemaining)}-${trialEndsAt.toISOString().slice(0, 10)}`;
        const shouldEmit = await this.redis.setNx(dedupKey, '1', TrialLifecycleService.DEDUP_TTL_SECONDS);

        if (!shouldEmit) {
            return;
        }

        this.txEventEmitter.emitAfterCommit(
            BillingEvents.TRIAL_REMINDER,
            new TrialReminderEvent(tenantId, tenantId, trialEndsAt.toISOString(), daysRemaining, now.toISOString())
        );
    }

    private async handleTrialExpired(tenant: Tenant, now: Date): Promise<void> {
        const tenantId = tenant.id;

        const manualPlan = await this.prisma.plan.findFirst({
            where: {
                tenantId,
                isActive: true,
                manualInvoicing: true,
                deletedAt: null
            }
        });

        if (manualPlan) {
            return;
        }

        const billing = await this.ensureBillingForTenant(tenantId);

        if (LIVE_SUBSCRIPTION_STATUSES.includes(billing.status)) {
            return;
        }

        const resetBilling = billing.plan !== BillingPlanEnum.TRIAL || billing.status !== SubscriptionStatusEnum.NONE;
        const oldTrialEndsAt = tenant.trialEndsAt;
        // Under the tenant, like every key of tenant data (US1.3.7 AC3): tenant:{tenant_id}:dedup:trial-expired-{day}.
        const dedupKey = `${tenantId}:dedup:trial-expired-${oldTrialEndsAt.toISOString().slice(0, 10)}`;
        const announce = await this.redis.setNx(dedupKey, '1', TrialLifecycleService.DEDUP_TTL_SECONDS);

        // The billing reset, the trial end and their events commit together.
        await this.prisma.$transaction(async (tx) => {
            if (resetBilling) {
                await tx.billing.update({
                    where: { id: billing.id },
                    data: {
                        plan: BillingPlanEnum.TRIAL,
                        status: SubscriptionStatusEnum.NONE,
                        pendingDowngradePlan: null,
                        downgradeScheduledAt: null,
                        cancellationReason: null,
                        cancellationRequestedAt: null,
                        cancellationEffectiveAt: null,
                        stripeSubscriptionId: null
                    }
                });
                this.txEventEmitter.emitAfterCommit(
                    BillingEvents.SUBSCRIPTION_CHANGED,
                    new SubscriptionChangedEvent(
                        billing.id,
                        billing.tenantId,
                        BillingPlanEnum.TRIAL,
                        SubscriptionStatusEnum.NONE,
                        undefined,
                        billing.stripeCustomerId ?? undefined
                    )
                );
            }
            // v5.3 R-ACT-09: the tenant is locked (with its plan back on the trial when billing was reset), announced as
            // tenant.plan_state_changed.
            const mirror = resetBilling ? tenantMirrorOf({ plan: BillingPlanEnum.TRIAL, stripeSubscriptionId: null }) : {};
            await this.planState.apply(tx, tenantId, { ...mirror, trialExpired: true });
            if (announce) {
                this.txEventEmitter.emitAfterCommit(
                    BillingEvents.TRIAL_EXPIRED,
                    new TrialExpiredEvent(tenantId, tenantId, oldTrialEndsAt.toISOString(), now.toISOString())
                );
            }
        });
    }

    private async ensureBillingForTenant(tenantId: string): Promise<Billing> {
        const existing = await this.prisma.billing.findUnique({
            where: { tenantId }
        });
        if (existing) {
            return existing;
        }

        return this.prisma.billing.create({
            data: {
                tenantId,
                plan: BillingPlanEnum.TRIAL,
                status: SubscriptionStatusEnum.NONE
            }
        });
    }
}
