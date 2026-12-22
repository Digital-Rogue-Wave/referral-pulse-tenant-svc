/**
 * Data-subject requests (US12.2.1, v5.7 API §3.15). Reuses the signed-up company of `billing-plan.steps.ts`; the request
 * goes through the real HTTP stack into the real Postgres.
 */

import { After, Then, When } from '@cucumber/cucumber';
import assert from 'assert';

import { theCompany } from '../common/billing-plan.steps';
import { fixturesPrisma } from '../../support/db.fixtures';
import type { BddWorldInterface } from '../../support/world';

const ASKED = '2026-11-03T09:12:00.000Z';
const DEADLINE = '2026-12-03T09:12:00.000Z';
const EMAIL = 'subject@example.test';

interface Answer {
    id: string;
    type: string;
    status: string;
    deadline: string;
    reference: string;
    receipts: Array<{ service: string; store: string; status: string }>;
}
let requestId = '';

After({ tags: '@data-subject-request' }, async function () {
    await fixturesPrisma.dataSubjectRequest.deleteMany({ where: { tenantId: theCompany().tenantId } });
    requestId = '';
});

When('I submit a {string} data-subject request', async function (this: BddWorldInterface, type: string) {
    this.response = await this.agent()
        .post('/api/v1/data-subject-requests')
        .set('Authorization', `Bearer ${this.currentToken}`)
        .set('Idempotency-Key', `bdd-dsr-${type}-${Date.now()}`)
        .send({ type, subject: { email: EMAIL }, requested_at: ASKED, reference: 'ticket-4471' });
    requestId = (this.response.body as Partial<Answer>).id ?? '';
});

Then(
    'the request is answered as {string}, {string}, due one month after the person asked',
    function (this: BddWorldInterface, type: string, status: string) {
        const body = this.response.body as Answer;
        assert.deepStrictEqual(
            { type: body.type, status: body.status, deadline: body.deadline, reference: body.reference },
            { type, status, deadline: DEADLINE, reference: 'ticket-4471' }
        );
    }
);

Then('every service that holds personal data reads {string}', function (this: BddWorldInterface, status: string) {
    const { receipts } = this.response.body as Answer;
    assert.deepStrictEqual(
        receipts.map(({ service, store }) => `${service}/${store}`),
        [
            'tenant/postgres',
            'referral/postgres',
            'reward/postgres',
            'segmentation/postgres',
            'analytics/postgres',
            'analytics/clickhouse',
            'notification/postgres',
            'ai/postgres',
            'ingestion/postgres'
        ]
    );
    assert.ok(receipts.every((receipt) => receipt.status === status));
});

Then('the stored request names the person only by hash', async function () {
    const row = await fixturesPrisma.dataSubjectRequest.findUniqueOrThrow({ where: { id: requestId } });
    const { email_hashes: hashes } = row.subjectKeys as { email_hashes: string[] };
    assert.strictEqual(hashes.length, 2);
    assert.ok(hashes.every((hash) => /^[0-9a-f]{64}$/.test(hash)));
    assert.ok(!JSON.stringify(row).includes(EMAIL));
});

Then('{string} is in the outbox for that request', async function (eventType: string) {
    const rows = await fixturesPrisma.eventOutbox.findMany({ where: { eventType } });
    assert.ok(
        rows.some((row) => JSON.stringify(row.payload).includes(requestId)),
        `no ${eventType} outbox row for ${requestId}`
    );
});

Then("the request is in the company's list", async function (this: BddWorldInterface) {
    const response = await this.agent().get('/api/v1/data-subject-requests').set('Authorization', `Bearer ${this.currentToken}`);
    assert.strictEqual(response.status, 200);
    assert.ok((response.body as { data: Answer[] }).data.some(({ id }) => id === requestId));
});
