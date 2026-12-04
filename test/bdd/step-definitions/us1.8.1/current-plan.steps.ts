/**
 * US1.8.1 — the current plan, its period and usage counters. The company and its Owner come from the shared
 * billing-plan steps (`@billing-plan`). The producers report their counters through the real internal route with a
 * Hydra client-credentials token of their own client id; the stand-in Keto holds only the usage.write capability
 * for them. Members of the other roles carry exactly their role's grants, in the token and in Keto.
 */

import { After, DataTable, Then, When } from '@cucumber/cucumber';
import assert from 'assert';
import { ulid } from 'ulid';

import { ServiceCapability } from '../../../../src/common/auth/authz/keto-tuples';
import { ROLE_GRANTS } from '../../../../src/common/auth/authz/permission-catalog';
import type { RoleEnum } from '../../../../src/common/enums/role.enum';
import { RedisService } from '../../../../src/common/redis/redis.service';
import { getTestApp } from '../../support/app.bootstrap';
import { ensureMember, fixturesPrisma } from '../../support/db.fixtures';
import { makeActiveUserToken, makeServiceToken } from '../../support/jwt.helper';
import { clearKetoTuples, setKetoTuples } from '../../support/nock.setup';
import type { BddWorldInterface } from '../../support/world';
import { theCompany } from '../common/billing-plan.steps';

/** The Hydra client ids the producers call tenant-service with (infra `service-clients.sh`). */
const PRODUCERS: Record<string, string> = { 'event-service': 'ingestion-svc', 'workflow-service': 'workflow-service' };
const UNGRANTED_CLIENT = 'bdd-us181-no-usage';
const CLIENTS = [...Object.values(PRODUCERS), UNGRANTED_CLIENT];

/** Capability decisions are cached 45 s (DB §3 keto:decision): each use starts from the stand-in Keto's answer. */
async function forgetUsageDecisions(): Promise<void> {
    const redis = getTestApp().get(RedisService);
    for (const clientId of CLIENTS) {
        await redis.del(`keto:decision:service:${clientId}:call:services:${ServiceCapability.USAGE_WRITE}`, false);
    }
}

After({ tags: '@us-1.8.1' }, async function () {
    // The producers' client ids are shared with other features: give them back Keto's default answer.
    for (const clientId of CLIENTS) {
        clearKetoTuples(`service:${clientId}`);
    }
    await forgetUsageDecisions();
});

const body = (world: BddWorldInterface): Record<string, unknown> => world.response?.body as Record<string, unknown>;

async function report(world: BddWorldInterface, clientId: string, metric: string, amount: number) {
    return world
        .agent()
        .post(`/api/v1/internal/tenants/${theCompany().tenantId}/usage/increment`)
        .set('Authorization', `Bearer ${makeServiceToken(clientId)}`)
        .send({ metric, amount });
}

When(
    /^(event-service|workflow-service) reports (\d+) "([a-z_]+)" for that company$/,
    async function (this: BddWorldInterface, producer: string, amount: string, metric: string) {
        const clientId = PRODUCERS[producer]!;
        setKetoTuples(`service:${clientId}`, ServiceCapability.USAGE_WRITE, ['services:call']);
        await forgetUsageDecisions();
        const response = await report(this, clientId, metric, Number(amount));
        assert.strictEqual(response.status, 200, `${producer} report refused: ${JSON.stringify(response.body)}`);
    }
);

Then(
    'a service without the usage.write capability is refused when it reports {string} for that company',
    async function (this: BddWorldInterface, metric: string) {
        setKetoTuples(`service:${UNGRANTED_CLIENT}`, ServiceCapability.TENANT_STATUS_READ, ['services:call']);
        await forgetUsageDecisions();
        const response = await report(this, UNGRANTED_CLIENT, metric, 1);
        assert.strictEqual(response.status, 403, JSON.stringify(response.body));
    }
);

Then('the plan is {string} for the current calendar month', function (this: BddWorldInterface, plan: string) {
    const now = new Date();
    const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
    const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString();
    assert.strictEqual(body(this)['plan'], plan);
    assert.deepStrictEqual(body(this)['period'], { start, end });
});

Then('the usage of {string} is {int} with no plan limit', function (this: BddWorldInterface, metric: string, used: number) {
    const metrics = body(this)['usage'] as { metric: string; current_usage: number; limit: number | null }[];
    const row = metrics.find((m) => m.metric === metric);
    assert.ok(row, `No ${metric} in the usage: ${JSON.stringify(metrics)}`);
    assert.strictEqual(row.current_usage, used);
    assert.strictEqual(row.limit, null);
});

Then('Event Ingestion reads these SDK limits as the company changes plan:', async function (this: BddWorldInterface, table: DataTable) {
    const { tenantId } = theCompany();
    for (const { plan, sdk_requests_per_minute } of table.hashes()) {
        // Both plan columns, as the Stripe webhook keeps them (`billings.plan` names the catalog row).
        await fixturesPrisma.tenant.update({ where: { id: tenantId }, data: { plan: plan!.toLowerCase() } });
        await fixturesPrisma.billing.upsert({
            where: { tenantId },
            update: { plan: plan! },
            create: { tenantId, plan: plan!, status: 'active' }
        });
        const response = await this.agent()
            .get(`/api/v1/internal/tenants/${tenantId}/entitlements`)
            .set('Authorization', `Bearer ${makeServiceToken('ingestion-svc')}`);
        assert.strictEqual(response.status, 200, JSON.stringify(response.body));
        const limits = (response.body as { limits: Record<string, unknown> }).limits;
        assert.strictEqual(limits['sdk_requests_per_minute'], Number(sdk_requests_per_minute), `plan ${plan}: ${JSON.stringify(response.body)}`);
    }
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
