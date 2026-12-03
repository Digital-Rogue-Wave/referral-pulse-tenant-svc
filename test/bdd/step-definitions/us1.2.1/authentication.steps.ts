/**
 * US1.2.1 — the gateway's token exchange: a Hydra access token (after a Kratos sign-in) becomes tenant-service's
 * internal JWT. Each scenario signs in a fresh member, removed afterwards; Keto answers from that member's tuples.
 */

import { After, Given, Then, When } from '@cucumber/cucumber';
import assert from 'assert';
import { createPublicKey, type JsonWebKeyInput } from 'crypto';
import * as jwt from 'jsonwebtoken';
import { ulid } from 'ulid';

import { ALL_PERMISSIONS, PERMISSION_CATALOG, ROLE_GRANTS } from '../../../../src/common/auth/authz/permission-catalog';
import { RoleEnum } from '../../../../src/common/enums/role.enum';
import { ensureMember, fixturesPrisma } from '../../support/db.fixtures';
import { makeActiveUserToken, makeHydraUserToken, tamperPayload } from '../../support/jwt.helper';
import { ketoChecksFor, setKetoTuples } from '../../support/nock.setup';
import type { BddWorldInterface } from '../../support/world';

const FIFTEEN_MINUTES = 15 * 60;

interface Member {
    tenantId: string;
    userId: string;
    kratosIdentityId: string;
    hydraToken: string;
}

let member: Member | null = null;
let role: RoleEnum | null = null;

After({ tags: '@auth' }, async function () {
    if (member) {
        await fixturesPrisma.userRole.deleteMany({ where: { userId: member.userId } });
        await fixturesPrisma.user.deleteMany({ where: { id: member.userId } });
    }
    member = null;
    role = null;
});

function theMember(): Member {
    assert.ok(member, 'No member signed in in this scenario');
    return member;
}

function exchange(world: BddWorldInterface, hydraToken: string, withGatewaySecret = true) {
    const request = world.agent().get('/internal/validate-token').set('Authorization', `Bearer ${hydraToken}`);
    return withGatewaySecret ? request.set('X-Gateway-Secret', process.env['GATEWAY_SHARED_SECRET']!) : request;
}

/** The exchange answers `{ token, expires_at, claims }`. */
function issued(world: BddWorldInterface): { token: string; payload: jwt.JwtPayload & Record<string, unknown> } {
    const body = world.response!.body as { token?: string; data?: { token?: string } };
    const token = body.token ?? body.data?.token;
    assert.ok(token, `No internal JWT in the exchange response: ${JSON.stringify(body)}`);
    return { token, payload: jwt.decode(token) as jwt.JwtPayload & Record<string, unknown> };
}

// ─── Given / When ────────────────────────────────────────────────────────────

Given('a member of tenant {string} has signed in through Kratos and holds a Hydra access token', async function (tenantId: string) {
    const userId = ulid();
    const kratosIdentityId = `kratos-us121-${userId.toLowerCase()}`;
    await ensureMember({ tenantId, userId, kratosIdentityId, email: `us121-${userId.toLowerCase()}@acme.com`, role: RoleEnum.OPERATOR });
    member = { tenantId, userId, kratosIdentityId, hydraToken: makeHydraUserToken(kratosIdentityId) };
});

Given(
    /^Keto holds the member's tuples of the "(owner|operator|support|viewer)" role in that tenant, and nothing else$/,
    function (granted: RoleEnum) {
        const { userId, tenantId } = theMember();
        role = granted;
        setKetoTuples(`user:${userId}`, tenantId, ROLE_GRANTS[granted]);
    }
);

Given(
    'I have a valid JWT for tenant {string} whose {string} was changed to {string} after signing',
    function (this: BddWorldInterface, tenantId: string, claim: string, value: string) {
        this.currentToken = tamperPayload(makeActiveUserToken(tenantId), claim, value);
    }
);

When('the gateway exchanges the Hydra access token', async function (this: BddWorldInterface) {
    this.response = await exchange(this, theMember().hydraToken);
});

When(
    'the gateway exchanges the Hydra access token with its {string} changed to {string} after signing',
    async function (this: BddWorldInterface, claim: string, value: string) {
        this.response = await exchange(this, tamperPayload(theMember().hydraToken, claim, value));
    }
);

When('the Hydra access token is presented for exchange without the gateway secret', async function (this: BddWorldInterface) {
    this.response = await exchange(this, theMember().hydraToken, false);
});

// ─── Then ────────────────────────────────────────────────────────────────────

Then('the internal JWT expires at most 15 minutes after it was issued', function (this: BddWorldInterface) {
    const { payload } = issued(this);
    assert.ok(payload.iat && payload.exp, 'The internal JWT has no iat/exp');
    const lifetime = payload.exp - payload.iat;
    assert.ok(lifetime > 0 && lifetime <= FIFTEEN_MINUTES, `Lifetime ${lifetime}s is not within (0, 900]`);
});

Then(
    /^the internal JWT carries the member's tenant_id and user_id, source "dashboard", key_type null and a perms list$/,
    function (this: BddWorldInterface) {
        const { payload } = issued(this);
        const { tenantId, userId } = theMember();
        assert.deepStrictEqual(
            {
                tenant_id: payload['tenant_id'],
                user_id: payload['user_id'],
                source: payload['source'],
                key_type: payload['key_type'],
                sub: payload.sub
            },
            { tenant_id: tenantId, user_id: userId, source: 'dashboard', key_type: null, sub: `user:${userId}` }
        );
        assert.ok(Array.isArray(payload['perms']) && payload['perms'].length > 0, 'perms is not a non-empty list');
    }
);

Then("the internal JWT verifies against tenant-service's published JWKS", async function (this: BddWorldInterface) {
    const { token } = issued(this);
    const jwks = (await this.agent().get('/.well-known/jwks.json')).body as { keys: (JsonWebKeyInput['key'] & { kid: string })[] };
    const kid = jwt.decode(token, { complete: true })?.header.kid;
    const jwk = jwks.keys.find((key) => key.kid === kid);
    assert.ok(jwk, `No published key with kid ${kid}`);
    const verified = jwt.verify(token, createPublicKey({ key: jwk, format: 'jwk' }), {
        algorithms: ['ES256'],
        issuer: process.env['AUTH_INTERNAL_ISSUER'],
        audience: process.env['AUTH_INTERNAL_AUDIENCE']
    });
    assert.ok(typeof verified === 'object');
});

Then('Keto was asked, for that member and tenant, about every permission of the thirteen namespaces', function () {
    const { userId, tenantId } = theMember();
    const checks = ketoChecksFor(`user:${userId}`);
    assert.strictEqual(Object.keys(PERMISSION_CATALOG).length, 13, 'The v5.2 catalogue has thirteen namespaces');
    assert.deepStrictEqual(new Set(checks.filter((c) => c.object === tenantId).map((c) => `${c.namespace}:${c.relation}`)), new Set(ALL_PERMISSIONS));
});

Then(/^the internal JWT's perms equal the member's "(owner|operator|support|viewer)" tuples$/, function (this: BddWorldInterface, granted: RoleEnum) {
    assert.strictEqual(granted, role, 'The scenario granted another role');
    const perms = issued(this).payload['perms'] as string[];
    assert.deepStrictEqual([...perms].sort(), [...ROLE_GRANTS[granted]].sort());
    assert.ok(perms.length < ALL_PERMISSIONS.length, 'The snapshot must not be the full catalogue');
});
