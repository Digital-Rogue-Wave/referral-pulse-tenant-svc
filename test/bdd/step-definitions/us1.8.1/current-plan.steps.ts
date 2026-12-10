/**
 * US1.8.1 — the current plan, its referral ARR cap and the last referral ARR analytics computed (v5.3 R-ACT-10).
 * The company and its Owner come from the shared billing-plan steps (`@billing-plan`), and so does analytics'
 * `analytics.referral_arr_computed`. Members of the other roles carry exactly their role's grants, in the token and
 * in Keto.
 */

import { Then } from '@cucumber/cucumber';
import assert from 'assert';
import { ulid } from 'ulid';

import { ROLE_GRANTS } from '../../../../src/common/auth/authz/permission-catalog';
import type { RoleEnum } from '../../../../src/common/enums/role.enum';
import { ensureMember, fixturesPrisma } from '../../support/db.fixtures';
import { makeActiveUserToken } from '../../support/jwt.helper';
import { setKetoTuples } from '../../support/nock.setup';
import type { BddWorldInterface } from '../../support/world';
import { theCompany } from '../common/billing-plan.steps';

const body = (world: BddWorldInterface): Record<string, unknown> => world.response?.body as Record<string, unknown>;

Then(
    'the plan is {string} in state {string} over the trial window, with no card on file',
    async function (this: BddWorldInterface, plan: string, planState: string) {
        const tenant = await fixturesPrisma.tenant.findUniqueOrThrow({
            where: { id: theCompany().tenantId },
            select: { trialStartedAt: true, trialEndsAt: true }
        });
        assert.ok(tenant.trialStartedAt, 'A signed-up company has a trial');
        assert.strictEqual(body(this)['plan'], plan);
        assert.strictEqual(body(this)['plan_state'], planState);
        assert.strictEqual(body(this)['card_on_file'], false);
        assert.deepStrictEqual(body(this)['period'], { start: tenant.trialStartedAt.toISOString(), end: tenant.trialEndsAt.toISOString() });
    }
);

Then(/^the plan's referral ARR cap is (none|\d+) in "([A-Z]{3})"$/, function (this: BddWorldInterface, cap: string, currency: string) {
    assert.deepStrictEqual(body(this)['cap'], { referral_arr: cap === 'none' ? null : Number(cap), currency });
});

Then('no referral ARR has been computed', function (this: BddWorldInterface) {
    assert.deepStrictEqual(body(this)['usage'], { referral_arr_12m: null, computed_at: null });
});

Then('the referral ARR is {int} computed at {string}', function (this: BddWorldInterface, referralArr: number, computedAt: string) {
    assert.deepStrictEqual(body(this)['usage'], { referral_arr_12m: referralArr, computed_at: computedAt });
});

Then('the plan state is {string}', function (this: BddWorldInterface, planState: string) {
    assert.strictEqual(body(this)['plan_state'], planState);
});

Then('a card is on file', function (this: BddWorldInterface) {
    assert.strictEqual(body(this)['card_on_file'], true);
});

Then(
    /^a member of that company with the role "(owner|operator|viewer|support)" gets (\d{3}) from "([^"]+)"$/,
    async function (this: BddWorldInterface, role: RoleEnum, status: string, path: string) {
        const { tenantId } = theCompany();
        const userId = ulid();
        const email = `us181-${userId.toLowerCase()}@acme.com`;
        await ensureMember({ tenantId, userId, kratosIdentityId: `kratos-us181-${userId.toLowerCase()}`, email, role });
        setKetoTuples(`user:${userId}`, tenantId, ROLE_GRANTS[role]);
        const response = await this.agent()
            .get(path)
            .set('Authorization', `Bearer ${makeActiveUserToken(tenantId, userId, [...ROLE_GRANTS[role]])}`);
        assert.strictEqual(response.status, Number(status), `${role}: ${JSON.stringify(response.body)}`);
    }
);
