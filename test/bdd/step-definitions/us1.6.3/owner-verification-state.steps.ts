/**
 * US1.6.3 — what the dashboard reads for the Owner's verification chip and payout banner. Reuses the signed-up company
 * of `common/billing-plan.steps.ts` and the session, callback and decision steps of `common/company-verification.steps.ts`.
 */

import { Given, Then } from '@cucumber/cucumber';
import assert from 'assert';

import { fixturesPrisma } from '../../support/db.fixtures';
import type { BddWorldInterface } from '../../support/world';
import { theCompany } from '../common/billing-plan.steps';

interface OwnerVerificationRead {
    status: string;
    verification: { status: string; reason: string | null } | null;
}

/** The banner as the dashboard draws it: shown while not verified, with the latest case's reason when rejected. */
interface Banner {
    shown: boolean;
    reason: string | null;
}

async function ownerRead(world: BddWorldInterface, token = world.currentToken): Promise<OwnerVerificationRead> {
    const response = await world.agent().get('/api/v1/verification').set('Authorization', `Bearer ${token}`);
    assert.strictEqual(response.status, 200, JSON.stringify(response.body));
    return response.body as OwnerVerificationRead;
}

async function tenantRecordStatus(world: BddWorldInterface): Promise<string> {
    const response = await world.agent().get('/api/v1/tenant').set('Authorization', `Bearer ${world.currentToken}`);
    assert.strictEqual(response.status, 200, JSON.stringify(response.body));
    const body = response.body as { verification_status?: string; verificationStatus?: string };
    return body.verification_status ?? body.verificationStatus ?? '';
}

function bannerOf(read: OwnerVerificationRead): Banner {
    if (read.status === 'verified') {
        return { shown: false, reason: null };
    }
    return { shown: true, reason: read.status === 'rejected' ? (read.verification?.reason ?? null) : null };
}

Then('the chip reads {string}', async function (this: BddWorldInterface, status: string) {
    assert.deepStrictEqual([(await ownerRead(this)).status, await tenantRecordStatus(this)], [status, status]);
});

Given('the payout banner shows, without a reason', async function (this: BddWorldInterface) {
    assert.deepStrictEqual(bannerOf(await ownerRead(this)), { shown: true, reason: null });
});

Then('the payout banner shows with the reason {string}', async function (this: BddWorldInterface, reason: string) {
    assert.deepStrictEqual(bannerOf(await ownerRead(this)), { shown: true, reason });
});

Then('my next read with the same token, without signing in again, shows no payout banner', async function (this: BddWorldInterface) {
    const read = await ownerRead(this, this.currentToken);
    assert.deepStrictEqual([read.status, bannerOf(read)], ['verified', { shown: false, reason: null }]);
});

Then('the decision is announced for my in-app feed as {string}', async function (status: string) {
    // notification-service turns a verified or rejected tenant.verified into the Owner's in-app item (US1.6.2 AC3).
    const rows = await fixturesPrisma.eventOutbox.findMany({
        where: { tenantId: theCompany().tenantId, eventType: 'tenant.verified' },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }]
    });
    const latest = rows.at(-1);
    assert.ok(latest, 'No tenant.verified was emitted');
    const properties = (latest.payload as unknown as { properties: { tenant_id: string; verification_status: string } }).properties;
    assert.deepStrictEqual([properties.tenant_id, properties.verification_status], [theCompany().tenantId, status]);
});
