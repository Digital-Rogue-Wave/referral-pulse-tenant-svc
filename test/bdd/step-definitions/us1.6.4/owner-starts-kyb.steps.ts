/**
 * US1.6.4 — the Owner starts company verification and reads its status. Reuses the signed-up company of
 * `common/billing-plan.steps.ts` and the session, callback and decision steps of `common/company-verification.steps.ts`.
 */

import { After, Given, Then, When } from '@cucumber/cucumber';
import { ROUTE_ARGS_METADATA } from '@nestjs/common/constants';
import { RouteParamtypes } from '@nestjs/common/enums/route-paramtypes.enum';
import assert from 'assert';

import { ALL_PERMISSIONS, ROLE_GRANTS } from '../../../../src/common/auth/authz/permission-catalog';
import { RoleEnum } from '../../../../src/common/enums/role.enum';
import { fixturesPrisma } from '../../support/db.fixtures';
import { makeActiveUserToken } from '../../support/jwt.helper';
import { clearKetoTuples, ketoChecksFor, setKetoTuples } from '../../support/nock.setup';
import { registeredRoutes } from '../../support/routes';
import type { BddWorldInterface } from '../../support/world';
import { theCompany } from '../common/billing-plan.steps';
import { theVerificationId } from '../common/company-verification.steps';

/** Argument kinds that would carry something the Owner uploads. */
const UPLOAD_ARGUMENTS = new Set<number>([RouteParamtypes.BODY, RouteParamtypes.FILE, RouteParamtypes.FILES]);

const ownerSubject = (): string => `user:${theCompany().ownerUserId}`;
let ketoSubject: string | null = null;

After({ tags: '@owner-starts-kyb' }, function () {
    if (ketoSubject) {
        clearKetoTuples(ketoSubject);
    }
    ketoSubject = null;
});

async function verificationRead(
    world: BddWorldInterface
): Promise<{ status: string; verification: { reason: string | null } | null; next_step: string }> {
    const response = await world.agent().get('/api/v1/verification').set('Authorization', `Bearer ${world.currentToken}`);
    assert.strictEqual(response.status, 200, JSON.stringify(response.body));
    return response.body as { status: string; verification: { reason: string | null } | null; next_step: string };
}

function ownerToken(perms: readonly string[]): string {
    return makeActiveUserToken(theCompany().tenantId, theCompany().ownerUserId, [...perms]);
}

// ─── Given / When ────────────────────────────────────────────────────────────

Given("Keto holds the Owner role's tuples for me", function () {
    ketoSubject = ownerSubject();
    setKetoTuples(ketoSubject, theCompany().tenantId, ROLE_GRANTS[RoleEnum.OWNER]);
});

Given('Keto no longer holds my {string} tuple, while my token still carries it', function (this: BddWorldInterface, permission: string) {
    assert.ok(this.currentToken, 'No token');
    ketoSubject = ownerSubject();
    setKetoTuples(
        ketoSubject,
        theCompany().tenantId,
        ROLE_GRANTS[RoleEnum.OWNER].filter((held) => held !== permission)
    );
});

Given('my token carries every permission but {string}', function (this: BddWorldInterface, permission: string) {
    this.currentToken = ownerToken([...ALL_PERMISSIONS].filter((held) => held !== permission));
});

Given('my token carries only {string}', function (this: BddWorldInterface, permission: string) {
    this.currentToken = ownerToken([permission]);
});

When("I read my company's verification", async function (this: BddWorldInterface) {
    this.response = await this.agent().get('/api/v1/verification').set('Authorization', `Bearer ${this.currentToken}`);
});

// ─── Then ────────────────────────────────────────────────────────────────────

Then('the only company verification routes are {string} and {string}, and neither takes a body', function (first: string, second: string) {
    const routes = registeredRoutes().filter((route) => route.url === '/api/v1/verification' || route.url.startsWith('/api/v1/verification/'));
    assert.deepStrictEqual(routes.map((route) => route.route).sort(), [first, second].sort());
    for (const route of routes) {
        const name = (route.handler as { name: string }).name;
        const args = (Reflect.getMetadata(ROUTE_ARGS_METADATA, route.controller, name) ?? {}) as Record<string, unknown>;
        const kinds = Object.keys(args).map((key) => Number(key.split(':')[0]));
        assert.ok(!kinds.some((kind) => UPLOAD_ARGUMENTS.has(kind)), `${route.route} takes ${JSON.stringify(Object.keys(args))}`);
    }
});

Then('Keto was asked {string} for my session', function (permission: string) {
    const [namespace, relation] = permission.split(':');
    const asked = ketoChecksFor(ownerSubject()).filter((check) => check.namespace === namespace && check.relation === relation);
    assert.strictEqual(asked.length, 1, `Keto was asked ${permission} ${asked.length} times`);
});

Then("no verification case is stored yet, and the company's verification reads {string}", async function (this: BddWorldInterface, status: string) {
    assert.strictEqual(await fixturesPrisma.tenantVerification.count({ where: { tenantId: theCompany().tenantId } }), 0);
    assert.strictEqual((await verificationRead(this)).status, status);
});

Then('the case is {string} and its evidence holds only the provider and its result reference', async function (status: string) {
    const row = await fixturesPrisma.tenantVerification.findUniqueOrThrow({ where: { id: theVerificationId() } });
    assert.deepStrictEqual(
        [row.tenantId, row.status, row.evidence],
        [
            theCompany().tenantId,
            status,
            { provider: 'fake', result: { outcome: 'verified', reason: null, reference: 'fake-applicant-1', labels: [], retry_allowed: false } }
        ]
    );
});

Then(
    'my verification read gives {string}, no reviewer notes and the next step {string}',
    async function (this: BddWorldInterface, status: string, nextStep: string) {
        const read = await verificationRead(this);
        assert.deepStrictEqual([read.status, read.verification?.reason ?? null, read.next_step], [status, null, nextStep]);
    }
);

Then(
    'my verification read gives {string}, the reviewer notes {string} and the next step {string}',
    async function (this: BddWorldInterface, status: string, notes: string, nextStep: string) {
        const read = await verificationRead(this);
        assert.deepStrictEqual([read.status, read.verification?.reason, read.next_step], [status, notes, nextStep]);
    }
);
