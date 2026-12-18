import { mock, MockProxy } from 'jest-mock-extended';

import { TransactionEventEmitterService } from '@common/events/transaction-event-emitter.service';
import { TenantPlanStateChangedEvent } from '@domains/tenant/events/tenant.events';
import { PlanState } from '@domains/tenant/tenant.types';

import { nextPlanState, PlanStateService } from './plan-state.service';

const TENANT = 't1';
const NO_TRIGGER = { trialExpired: false, cardAdded: false };

describe('nextPlanState (v5.3 Product Spec R-ACT-09/10)', () => {
    it.each([
        ['grow', 4_999_999, PlanState.OK],
        ['grow', 5_000_000, PlanState.CAP_REACHED],
        ['scale', 5_000_000, PlanState.OK],
        ['scale', 10_000_000, PlanState.CAP_REACHED],
        ['enterprise', 900_000_000, PlanState.OK],
        ['trial', 900_000_000, PlanState.OK],
        ['grow', null, PlanState.OK]
    ])('a %s tenant at %p minor units of referral ARR is %s', (plan, referralArr12m, state) => {
        expect(nextPlanState(PlanState.OK, { plan, referralArr12m, ...NO_TRIGGER })).toBe(state);
    });

    it('lifts cap_reached once the ARR falls below the cap', () => {
        expect(nextPlanState(PlanState.CAP_REACHED, { plan: 'grow', referralArr12m: 1_000, ...NO_TRIGGER })).toBe(PlanState.OK);
    });

    it('locks an expired trial whatever the cap says', () => {
        expect(nextPlanState(PlanState.CAP_REACHED, { plan: 'grow', referralArr12m: 9_000_000, trialExpired: true, cardAdded: false })).toBe(
            PlanState.TRIAL_LOCKED
        );
    });

    it('keeps the trial lock until a card is on file, then measures the cap', () => {
        const locked = { plan: 'grow', referralArr12m: 9_000_000 };
        expect(nextPlanState(PlanState.TRIAL_LOCKED, { ...locked, ...NO_TRIGGER })).toBe(PlanState.TRIAL_LOCKED);
        expect(nextPlanState(PlanState.TRIAL_LOCKED, { ...locked, trialExpired: false, cardAdded: true })).toBe(PlanState.CAP_REACHED);
    });
});

describe('PlanStateService — the one writer of tenants.plan_state', () => {
    let events: MockProxy<TransactionEventEmitterService>;
    let tx: { tenant: { findUnique: jest.Mock; update: jest.Mock } };
    let service: PlanStateService;

    const tenantIs = (plan: string, planState: PlanState, referralArr12m: number | null, trialLockedAt: Date | null = null) =>
        tx.tenant.findUnique.mockResolvedValue({
            plan,
            planState,
            trialLockedAt,
            referralArr12m: referralArr12m === null ? null : BigInt(referralArr12m)
        });
    const announced = (): TenantPlanStateChangedEvent[] => events.emitAfterCommit.mock.calls.map(([, event]) => event as TenantPlanStateChangedEvent);

    beforeEach(() => {
        events = mock<TransactionEventEmitterService>();
        tx = { tenant: { findUnique: jest.fn(), update: jest.fn() } };
        service = new PlanStateService(events);
    });

    it('marks a Grow tenant whose referral ARR reaches €50K cap_reached and announces it with the cap (Event Model)', async () => {
        tenantIs('grow', PlanState.OK, 1_000_000);
        const computedAt = new Date('2026-12-07T02:00:00Z');

        await service.apply(tx as never, TENANT, { referralArr12m: 5_000_000, referralArrComputedAt: computedAt });

        expect(tx.tenant.update).toHaveBeenCalledWith({
            where: { id: TENANT },
            data: { referralArrComputedAt: computedAt, referralArr12m: BigInt(5_000_000), planState: PlanState.CAP_REACHED, trialLockedAt: null }
        });
        expect(events.emitAfterCommit).toHaveBeenCalledWith('tenant.plan_state_changed', expect.any(TenantPlanStateChangedEvent));
        expect(announced()[0]).toMatchObject({
            tenantId: TENANT,
            plan: 'grow',
            planState: 'cap_reached',
            previousState: 'ok',
            reason: 'cap_reached',
            cap: { referralArr: 5_000_000, currency: 'EUR' },
            referralArr12m: 5_000_000
        });
    });

    it('announces cap_cleared when the ARR falls back below the cap', async () => {
        tenantIs('grow', PlanState.CAP_REACHED, 6_000_000);

        await service.apply(tx as never, TENANT, { referralArr12m: 4_000_000 });

        expect(announced()[0]).toMatchObject({ planState: 'ok', previousState: 'cap_reached', reason: 'cap_cleared' });
    });

    it('announces nothing when neither the plan nor its state moved', async () => {
        tenantIs('grow', PlanState.OK, 1_000_000);

        await service.apply(tx as never, TENANT, { referralArr12m: 2_000_000 });

        expect(tx.tenant.update).toHaveBeenCalled();
        expect(events.emitAfterCommit).not.toHaveBeenCalled();
    });

    it('lifts the trial lock when a card is on file (R-ACT-09)', async () => {
        tenantIs('trial', PlanState.TRIAL_LOCKED, null);
        const cardOnFileAt = new Date('2026-12-07T10:00:00Z');

        await service.apply(tx as never, TENANT, { plan: 'grow', stripeSubscriptionId: 'sub_1', cardOnFileAt });

        expect(tx.tenant.update.mock.calls[0]![0].data).toEqual({
            plan: 'grow',
            stripeSubscriptionId: 'sub_1',
            cardOnFileAt,
            planState: PlanState.OK,
            trialLockedAt: null
        });
        expect(announced()[0]).toMatchObject({ plan: 'grow', planState: 'ok', previousState: 'trial_locked', reason: 'card_on_file' });
    });

    it('locks an expired trial with reason trial_expired', async () => {
        tenantIs('trial', PlanState.OK, null);

        await service.apply(tx as never, TENANT, { trialExpired: true });

        expect(tx.tenant.update).toHaveBeenCalledWith({
            where: { id: TENANT },
            data: { planState: PlanState.TRIAL_LOCKED, trialLockedAt: expect.any(Date) }
        });
        expect(announced()[0]).toMatchObject({ planState: 'trial_locked', previousState: 'ok', reason: 'trial_expired', cap: { referralArr: null } });
    });

    it('keeps the day the trial locked, so deletion is counted from it, and clears it once a card is added', async () => {
        const lockedAt = new Date('2026-10-01T00:00:00Z');
        tenantIs('trial', PlanState.TRIAL_LOCKED, null, lockedAt);

        await service.apply(tx as never, TENANT, { cardOnFileAt: new Date() });

        expect(tx.tenant.update.mock.calls[0][0].data).toMatchObject({ planState: 'ok', trialLockedAt: null });
    });

    it('announces a plan change, even when the state stays, so the edge copies carry the new plan and cap', async () => {
        tenantIs('grow', PlanState.OK, 1_000_000);

        await service.apply(tx as never, TENANT, { plan: 'scale' });

        expect(announced()[0]).toMatchObject({
            plan: 'scale',
            planState: 'ok',
            previousState: 'ok',
            reason: 'plan_changed',
            cap: { referralArr: 10_000_000 }
        });
    });

    it('lifts the cap on an upgrade that raises it, as a plan change', async () => {
        tenantIs('grow', PlanState.CAP_REACHED, 6_000_000);

        await service.apply(tx as never, TENANT, { plan: 'scale' });

        expect(announced()[0]).toMatchObject({ plan: 'scale', planState: 'ok', previousState: 'cap_reached', reason: 'plan_changed' });
    });

    it('leaves a tenant it does not know alone', async () => {
        tx.tenant.findUnique.mockResolvedValue(null);

        await service.apply(tx as never, 'gone', { trialExpired: true });

        expect(tx.tenant.update).not.toHaveBeenCalled();
        expect(events.emitAfterCommit).not.toHaveBeenCalled();
    });
});
