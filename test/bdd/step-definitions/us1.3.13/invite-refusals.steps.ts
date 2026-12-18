/** US1.3.13 — clear refusals of an invitation. Reuses US1.4.1's fresh tenant and signed-in Owner (and its cleanup). */

import { Given, Then, When } from '@cucumber/cucumber';
import assert from 'assert';
import { createHash } from 'crypto';
import type { Response } from 'supertest';
import { ulid } from 'ulid';

import { RoleEnum } from '../../../../src/common/enums/role.enum';
import { ensureMember, fixturesPrisma } from '../../support/db.fixtures';
import { makeInviteeToken } from '../../support/jwt.helper';
import { stubKratosIdentity } from '../../support/nock.setup';
import type { BddWorldInterface } from '../../support/world';
import { theOwner } from '../us1.4.1/create-api-keys.steps';

let answer: Response | null = null;

/** One address per person and tenant: a person belongs to one scenario. */
const addressOf = (who: string): string => `us1313-${who}-${theOwner().tenantId.toLowerCase()}@acme.com`;
const tokenOf = (who: string): string => `us1313-${who}-${theOwner().tenantId}`;

Given('{string} is an active member of the tenant', async function (who: string) {
    const userId = ulid();
    await ensureMember({
        tenantId: theOwner().tenantId,
        userId,
        kratosIdentityId: `kratos-us1313-${userId.toLowerCase()}`,
        email: addressOf(who),
        role: RoleEnum.VIEWER
    });
});

Given('{string} holds an invitation to the tenant', async function (who: string) {
    await fixturesPrisma.invitation.create({
        data: {
            tenantId: theOwner().tenantId,
            email: addressOf(who),
            role: RoleEnum.VIEWER,
            tokenHash: createHash('sha256').update(tokenOf(who), 'utf8').digest('hex'),
            expiresAt: new Date(Date.now() + 86_400_000)
        }
    });
});

When('the Owner sends {string} an invitation as {string}', async function (this: BddWorldInterface, who: string, role: string) {
    answer = await this.agent()
        .post('/api/v1/users/invite')
        .set('Authorization', `Bearer ${theOwner().token}`)
        .set('Idempotency-Key', `us1313-${ulid()}`)
        .send({ email: addressOf(who), role });
});

When('{string} accepts the invitation', async function (this: BddWorldInterface, who: string) {
    const identityId = `kratos-us1313-${ulid().toLowerCase()}`;
    stubKratosIdentity(identityId, addressOf(who));
    answer = await this.agent()
        .post(`/api/v1/invitations/public/${tokenOf(who)}/accept`)
        .set('Authorization', `Bearer ${makeInviteeToken(addressOf(who), identityId)}`)
        .set('Idempotency-Key', `us1313-${ulid()}`);
});

Then('the invitation is refused with {int} {string}', function (status: number, code: string) {
    assert.strictEqual(answer?.status, status, JSON.stringify(answer?.body));
    assert.strictEqual((answer.body as { error: { code: string } }).error.code, code);
});

Then('the invitation answers 201, and {string} holds one pending invitation, as {string}', async function (who: string, role: string) {
    assert.strictEqual(answer?.status, 201, JSON.stringify(answer?.body));
    const invitations = await fixturesPrisma.invitation.findMany({ where: { tenantId: theOwner().tenantId, email: addressOf(who) } });
    assert.deepStrictEqual(
        invitations.map((invitation) => [invitation.status, invitation.role]),
        [['pending', role]]
    );
});

Then('{string} is not a member of the tenant', async function (who: string) {
    assert.strictEqual(
        await fixturesPrisma.user.count({ where: { tenantId: theOwner().tenantId, email: addressOf(who), status: { not: 'invited' } } }),
        0
    );
});
