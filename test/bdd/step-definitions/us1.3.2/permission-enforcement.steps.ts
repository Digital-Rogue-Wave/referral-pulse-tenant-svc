/**
 * US1.3.2 — the catalogue and its enforcement. AC1 reads every route the running application registered; AC2 and AC3
 * sign in the Owner of a fresh tenant (deleted afterwards), exchange a Hydra token for tenant-service's own internal
 * JWT, then remove one tuple from the stand-in Keto.
 */

import { After, DataTable, Given, Then, When } from '@cucumber/cucumber';
import { RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA, VERSION_METADATA } from '@nestjs/common/constants';
import { ModulesContainer } from '@nestjs/core';
import assert from 'assert';
import * as jwt from 'jsonwebtoken';
import { ulid } from 'ulid';

import { LIVE_CHECK_PERMISSIONS, PERMISSION_CATALOG, ROLE_GRANTS } from '../../../../src/common/auth/authz/permission-catalog';
import { PERMISSIONS_KEY, PLATFORM_ADMIN_KEY, SERVICE_CAPABILITIES_KEY } from '../../../../src/common/auth/require-permission.decorator';
import { RoleEnum } from '../../../../src/common/enums/role.enum';
import { RedisService } from '../../../../src/common/redis/redis.service';
import { IS_PUBLIC_KEY } from '../../../../src/types/app.type';
import { getTestApp } from '../../support/app.bootstrap';
import { cleanupTenant, createActiveTenant, ensureMember, fixturesPrisma } from '../../support/db.fixtures';
import { makeHydraUserToken } from '../../support/jwt.helper';
import { ketoChecksFor, setKetoTuples } from '../../support/nock.setup';
import type { BddWorldInterface } from '../../support/world';

const FIFTEEN_MINUTES = 15 * 60;

interface Owner {
    tenantId: string;
    userId: string;
    internalToken: string | null;
}

let owner: Owner | null = null;
/** How many Keto checks the Owner had when the tuple was removed: what the next call asked is everything after it. */
let checksAtRemoval = 0;
let seededDecisionKey: string | null = null;

const redis = (): RedisService => getTestApp().get(RedisService);

After({ tags: '@permission-enforcement' }, async function () {
    if (seededDecisionKey) {
        await redis().del(seededDecisionKey, false);
    }
    if (owner) {
        await fixturesPrisma.userRole.deleteMany({ where: { userId: owner.userId } });
        await fixturesPrisma.user.deleteMany({ where: { tenantId: owner.tenantId } });
        await cleanupTenant(owner.tenantId);
    }
    owner = null;
    checksAtRemoval = 0;
    seededDecisionKey = null;
});

function theOwner(): Owner {
    assert.ok(owner, 'No Owner signed in in this scenario');
    return owner;
}

function theInternalToken(): string {
    const { internalToken } = theOwner();
    assert.ok(internalToken, 'The Hydra token was not exchanged in this scenario');
    return internalToken;
}

const subject = (): string => `user:${theOwner().userId}`;

function checksSinceRemoval(permission: string) {
    const [namespace, relation] = permission.split(':');
    return ketoChecksFor(subject())
        .slice(checksAtRemoval)
        .filter((check) => check.namespace === namespace && check.relation === relation);
}

/** `METHOD /v{version}/{controller path}/{handler path}` for every route handler the application registered. */
function registeredRoutes(): { route: string; handler: object; controller: object }[] {
    const routes: { route: string; handler: object; controller: object }[] = [];
    for (const module of getTestApp().get(ModulesContainer).values()) {
        for (const wrapper of module.controllers.values()) {
            const controller = wrapper.metatype as unknown as { prototype: Record<string, unknown> } | null;
            if (!controller) {
                continue;
            }
            const base = String(Reflect.getMetadata(PATH_METADATA, controller) ?? '');
            // A version-neutral controller carries a symbol, a multi-version one an array: only a plain string is a prefix.
            const declaredVersion: unknown = Reflect.getMetadata(VERSION_METADATA, controller);
            const version = typeof declaredVersion === 'string' ? declaredVersion : undefined;
            for (const name of Object.getOwnPropertyNames(controller.prototype)) {
                const handler = controller.prototype[name];
                if (name === 'constructor' || typeof handler !== 'function' || Reflect.getMetadata(PATH_METADATA, handler) === undefined) {
                    continue;
                }
                const method = RequestMethod[Reflect.getMetadata(METHOD_METADATA, handler) as number];
                const path = [version ? `v${version}` : '', base, String(Reflect.getMetadata(PATH_METADATA, handler))]
                    .flatMap((part) => part.split('/'))
                    .filter(Boolean)
                    .join('/');
                routes.push({ route: `${method} /${path}`, handler, controller });
            }
        }
    }
    return routes;
}

function declaresAuthorization(handler: object, controller: object): boolean {
    const declared = (key: string): boolean => Reflect.getMetadata(key, handler) !== undefined || Reflect.getMetadata(key, controller) !== undefined;
    return [PERMISSIONS_KEY, SERVICE_CAPABILITIES_KEY, PLATFORM_ADMIN_KEY, IS_PUBLIC_KEY].some(declared);
}

// ─── Given / When ────────────────────────────────────────────────────────────

Given("the Owner of a fresh tenant has signed in, Keto holding the Owner role's tuples for them", async function () {
    const tenantId = ulid();
    const userId = ulid();
    await createActiveTenant(tenantId);
    await ensureMember({
        tenantId,
        userId,
        kratosIdentityId: `kratos-us132-${userId.toLowerCase()}`,
        email: `us132-${userId.toLowerCase()}@acme.com`,
        role: RoleEnum.OWNER
    });
    setKetoTuples(`user:${userId}`, tenantId, ROLE_GRANTS[RoleEnum.OWNER]);
    owner = { tenantId, userId, internalToken: null };
});

Given(
    'the gateway has exchanged their Hydra access token for an internal JWT carrying {string}',
    async function (this: BddWorldInterface, permission: string) {
        const hydraToken = makeHydraUserToken(`kratos-us132-${theOwner().userId.toLowerCase()}`);
        const response = await this.agent()
            .get('/internal/validate-token')
            .set('X-Gateway-Secret', process.env['GATEWAY_SHARED_SECRET']!)
            .set('Authorization', `Bearer ${hydraToken}`);
        assert.strictEqual(response.status, 200, `Exchange failed: ${JSON.stringify(response.body)}`);
        const body = response.body as { token?: string; data?: { token?: string } };
        const token = body.token ?? body.data?.token;
        assert.ok(token, 'No internal JWT in the exchange response');
        const perms = (jwt.decode(token) as { perms?: string[] }).perms ?? [];
        assert.ok(perms.includes(permission), `The internal JWT's perms lack ${permission}`);
        theOwner().internalToken = token;
    }
);

Given('that internal JWT expires at most 15 minutes after it was issued', function () {
    const { iat, exp } = jwt.decode(theInternalToken()) as jwt.JwtPayload;
    assert.ok(iat && exp && exp - iat > 0 && exp - iat <= FIFTEEN_MINUTES, `Lifetime ${String(exp! - iat!)}s is not within (0, 900]`);
});

Given(
    /^Keto no longer holds the Owner's "([a-z_]+:[a-z_]+)" tuple(, while the decision cache still says "allow")?$/,
    async function (permission: string, staleCache?: string) {
        const { tenantId } = theOwner();
        setKetoTuples(
            subject(),
            tenantId,
            ROLE_GRANTS[RoleEnum.OWNER].filter((held) => held !== permission)
        );
        checksAtRemoval = 0;
        if (staleCache) {
            const [namespace, relation] = permission.split(':');
            // The key the decision cache uses (DB §3 `keto:decision`): a stale "allow" that a live check must ignore.
            seededDecisionKey = `keto:decision:${subject()}:${relation}:${namespace}:${tenantId}`;
            await redis().set(seededDecisionKey, 'allow', { tenantScoped: false, serialize: false, ttl: 45 });
        }
    }
);

When(/^the Owner lists the tenant's (API keys|users) with (?:that|the same) internal JWT$/, async function (this: BddWorldInterface, what: string) {
    const path = what === 'API keys' ? '/api/v1/api-keys' : '/api/v1/users';
    this.response = await this.agent().get(path).set('Authorization', `Bearer ${theInternalToken()}`);
});

// ─── Then ────────────────────────────────────────────────────────────────────

Then(
    'every tenant-service route declares a catalogue permission, a service capability, the platform-admin gate or public access, except these self-scoped routes',
    function (table: DataTable) {
        const selfScoped = new Set(table.hashes().map((row) => `${row['method']} ${row['path']}`));
        const routes = registeredRoutes();
        assert.ok(routes.length > 50, `Only ${routes.length} routes found`);
        const undeclared = routes.filter(({ handler, controller }) => !declaresAuthorization(handler, controller)).map(({ route }) => route);
        assert.deepStrictEqual(undeclared.sort(), [...selfScoped].sort());
    }
);

Then('the catalogue holds exactly these namespaces and relations', function (table: DataTable) {
    const expected = Object.fromEntries(table.hashes().map((row) => [row['namespace'], row['relations']!.split(' ')]));
    assert.deepStrictEqual(
        Object.fromEntries(Object.entries(PERMISSION_CATALOG).map(([namespace, relations]) => [namespace, [...relations]])),
        expected
    );
});

Then('exactly these permissions are checked live, every other one from the JWT snapshot', function (table: DataTable) {
    assert.deepStrictEqual(
        [...LIVE_CHECK_PERMISSIONS].sort(),
        table
            .hashes()
            .map((row) => row['permission'])
            .sort()
    );
});

Then('Keto was asked {string} for that call', function (permission: string) {
    assert.strictEqual(checksSinceRemoval(permission).length, 1, `Keto was asked ${permission} ${checksSinceRemoval(permission).length} times`);
});

Then('Keto was not asked {string} for that call', function (permission: string) {
    assert.strictEqual(checksSinceRemoval(permission).length, 0, `Keto was asked ${permission}`);
});
