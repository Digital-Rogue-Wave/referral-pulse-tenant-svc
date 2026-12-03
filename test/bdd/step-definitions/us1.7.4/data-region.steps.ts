/**
 * US1.7.4 — the tenant data region (v5.2 API §8.3: EU-only, eu-central-1 primary, eu-west-1 failover; R-CTX-01).
 * Reuses the signed-up company of `common/billing-plan.steps.ts`, the settings PATCH of `common/owner-settings.steps.ts`
 * and the profile update of `us1.7.3`. The database CHECK is exercised on the real Postgres row.
 */

import { Then } from '@cucumber/cucumber';
import { ConfigService } from '@nestjs/config';
import assert from 'assert';

import awsConfig from '../../../../src/config/aws.config';
import { EU_DATA_REGIONS } from '../../../../src/config/eu-data-regions';
import { getTestApp } from '../../support/app.bootstrap';
import { fixturesPrisma } from '../../support/db.fixtures';
import type { BddWorldInterface } from '../../support/world';
import { theCompany } from '../common/billing-plan.steps';

async function storedRegion(): Promise<string> {
    const tenant = await fixturesPrisma.tenant.findUniqueOrThrow({ where: { id: theCompany().tenantId }, select: { dataRegion: true } });
    return tenant.dataRegion;
}

function startedIn(region: string): () => unknown {
    return () => {
        const original = process.env.AWS_REGION;
        process.env.AWS_REGION = region;
        try {
            return awsConfig();
        } finally {
            process.env.AWS_REGION = original;
        }
    };
}

Then('the tenant record shows the data region {string}', function (this: BddWorldInterface, region: string) {
    assert.strictEqual((this.response.body as Record<string, unknown>)['data_region'], region);
});

Then("the company's data region is still {string}", async function (region: string) {
    assert.strictEqual(await storedRegion(), region);
});

Then('the company was created in {string} and tenant.created announced it', async function (region: string) {
    assert.strictEqual(await storedRegion(), region);
    const [row] = await fixturesPrisma.eventOutbox.findMany({ where: { tenantId: theCompany().tenantId, eventType: 'tenant.created' } });
    assert.ok(row, 'no tenant.created in the outbox');
    assert.strictEqual((row.payload as { properties: Record<string, unknown> }).properties['data_region'], region);
});

Then('storing the data region {string} for the company is refused by the database', async function (region: string) {
    await assert.rejects(
        fixturesPrisma.tenant.update({ where: { id: theCompany().tenantId }, data: { dataRegion: region } }),
        /tenants_data_region_check/
    );
});

Then('storing the data region {string} for the company is accepted by the database', async function (region: string) {
    await fixturesPrisma.tenant.update({ where: { id: theCompany().tenantId }, data: { dataRegion: region } });
});

Then("tenant-service runs in the company's data region {string}", async function (region: string) {
    const running = getTestApp()
        .get(ConfigService)
        .getOrThrow<string>('aws.region', { infer: true } as never);
    assert.deepStrictEqual([running, await storedRegion()], [region, region]);
    assert.ok((EU_DATA_REGIONS as readonly string[]).includes(running));
});

Then('a tenant-service configured for {string} refuses to start', function (region: string) {
    assert.throws(startedIn(region), /AWS config validation failed/);
});

Then('a tenant-service configured for {string} starts', function (region: string) {
    assert.doesNotThrow(startedIn(region));
});
