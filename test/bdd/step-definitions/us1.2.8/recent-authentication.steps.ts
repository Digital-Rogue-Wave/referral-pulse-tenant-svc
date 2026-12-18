/**
 * US1.2.8 — a money-configuration call needs a recent sign-in. Reuses US1.4.1's fresh tenant and signed-in Owner (and
 * its cleanup); Kratos' session list is nock, aged with `lastSignedIn`.
 */

import { DataTable, Given, Then, When } from '@cucumber/cucumber';
import assert from 'assert';
import type { Response } from 'supertest';
import { ulid } from 'ulid';

import { fixturesPrisma } from '../../support/db.fixtures';
import { lastSignedIn } from '../../support/nock.setup';
import type { BddWorldInterface } from '../../support/world';
import { API_KEYS } from '../common/api-key.steps';
import { theOwner } from '../us1.4.1/create-api-keys.steps';

/** A body every one of these routes would accept, so that only the missing sign-in can refuse it. */
const BODIES: Record<string, object> = {
    'POST /api/v1/connections': { provider: 'stripe', credentials: { signing_secret: 'whsec_us128_0123456789abcdef' } },
    'POST /api/v1/connections/x/rotate': { credentials: { signing_secret: 'whsec_us128_0123456789abcdef' } },
    'POST /api/v1/api-keys': { label: 'Backend', key_type: 'secret' }
};

let answers: { call: string; response: Response }[] = [];

function send(world: BddWorldInterface, call: string, idempotencyKey: string): Promise<Response> {
    const [method, path] = call.split(' ') as [string, string];
    return world
        .agent()
        [method.toLowerCase() as 'get' | 'post' | 'delete'](path)
        .set('Authorization', `Bearer ${theOwner().token}`)
        .set('Idempotency-Key', idempotencyKey)
        .send(BODIES[call]);
}

Given('the Owner last signed in {int} minutes ago', function (minutes: number) {
    lastSignedIn(theOwner().identityId, minutes);
});

Given('the tenant is closing', async function () {
    await fixturesPrisma.tenant.update({
        where: { id: theOwner().tenantId },
        data: { status: 'closing', closingAt: new Date(), exportWindowEndsAt: new Date(Date.now() + 30 * 86_400_000) }
    });
});

When('the Owner sends each of these calls', async function (this: BddWorldInterface, table: DataTable) {
    answers = [];
    for (const { call } of table.hashes() as { call: string }[]) {
        answers.push({ call, response: await send(this, call, `us128-${ulid()}`) });
    }
});

When('the Owner asks for an API key with the Idempotency-Key {string}', async function (this: BddWorldInterface, key: string) {
    const call = `POST ${API_KEYS}`;
    answers = [{ call, response: await send(this, call, `us128-${key}-${theOwner().tenantId}`) }];
});

Then('each is refused with {int} {string}', function (status: number, code: string) {
    assert.deepStrictEqual(
        answers.map(({ call, response }) => [call, response.status, (response.body as { error?: { code?: string } }).error?.code]),
        answers.map(({ call }) => [call, status, code])
    );
});

Then(/^(?:each|that call) is answered with (\d+)$/, function (status: string) {
    for (const { call, response } of answers) {
        assert.strictEqual(response.status, Number(status), `${call}: ${JSON.stringify(response.body)}`);
    }
});

Then('the tenant is active, with no API key and no connection', async function () {
    const { tenantId } = theOwner();
    const tenant = await fixturesPrisma.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { status: true } });
    const written = [
        await fixturesPrisma.apiKey.count({ where: { tenantId } }),
        await fixturesPrisma.providerConnection.count({ where: { tenantId } })
    ];
    assert.deepStrictEqual([tenant.status, ...written], ['active', 0, 0]);
});
