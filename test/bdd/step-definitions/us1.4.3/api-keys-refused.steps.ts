/**
 * US1.4.3 — API keys reach ingestion and the SDK only. Reuses US1.4.1's fresh tenant, Owner and created keys (and their
 * cleanup). The gateway's forwardAuth call is played as Traefik makes it: the client's `Authorization` with the gateway
 * secret and `X-Forwarded-Method` / `X-Forwarded-Uri`.
 */

import { DataTable, Then, When } from '@cucumber/cucumber';
import assert from 'assert';
import type { Response } from 'supertest';
import { ulid } from 'ulid';

import { AppLoggerService } from '../../../../src/common/logging/app-logger.service';
import { IS_PUBLIC_KEY } from '../../../../src/types/app.type';
import { CredentialResolverService } from '../../../../src/features/identity-gateway/credential-resolver.service';
import { getTestApp } from '../../support/app.bootstrap';
import { declares, registeredRoutes } from '../../support/routes';
import type { BddWorldInterface } from '../../support/world';
import { createdKeys, rawKeyOf, theOwner, type Created } from '../us1.4.1/create-api-keys.steps';

let exchanges: { key: string; route: string; response: Response }[] = [];
let calls: { key: string; route: string; status: number; type?: string }[] = [];
let warnings: unknown[][] = [];
let printed = '';

const keyOfType = (keyType: string): Created => {
    const key = createdKeys().find((entry) => entry.keyType === keyType);
    assert.ok(key, `No ${keyType} key created in this scenario`);
    return key;
};

/** Traefik forwardAuth: the client's credential, the gateway secret and the route the client asked for. */
function forwardAuth(world: BddWorldInterface, rawKey: string, method: string, route: string): Promise<Response> {
    return world
        .agent()
        .get('/internal/validate-token')
        .set('X-Gateway-Secret', process.env['GATEWAY_SHARED_SECRET']!)
        .set('Authorization', `Bearer ${rawKey}`)
        .set('X-Forwarded-Method', method)
        .set('X-Forwarded-Uri', route);
}

/** The resolver's logger and everything written to stdout while `work` runs. */
async function watchingLogs<T>(work: () => Promise<T>): Promise<T> {
    const resolver = getTestApp().get(CredentialResolverService);
    const logger = (resolver as unknown as { logger: AppLoggerService }).logger;
    const warn = logger.warn.bind(logger);
    const write = process.stdout.write.bind(process.stdout);
    warnings = [];
    printed = '';
    logger.warn = ((...args: unknown[]) => {
        warnings.push(args);
        return (warn as (...a: unknown[]) => void)(...args);
    }) as AppLoggerService['warn'];
    process.stdout.write = ((chunk: unknown, ...rest: unknown[]) => {
        printed += String(chunk);
        return (write as (...a: unknown[]) => boolean)(chunk, ...rest);
    }) as typeof process.stdout.write;
    try {
        return await work();
    } finally {
        logger.warn = warn;
        process.stdout.write = write;
    }
}

// ─── When ────────────────────────────────────────────────────────────────────

When('the gateway exchanges each key for these routes', async function (this: BddWorldInterface, table: DataTable) {
    exchanges = [];
    for (const keyType of ['secret', 'publishable']) {
        for (const row of table.hashes()) {
            const response = await forwardAuth(this, rawKeyOf(keyOfType(keyType)), row['method']!, row['route']!);
            exchanges.push({ key: keyType, route: `${row['method']} ${row['route']}`, response });
        }
    }
});

When(
    /^the gateway exchanges the "(secret|publishable)" key for "(\w+) ([^"]+)"$/,
    async function (this: BddWorldInterface, keyType: string, method: string, route: string) {
        const response = await watchingLogs(() => forwardAuth(this, rawKeyOf(keyOfType(keyType)), method, route));
        exchanges = [{ key: keyType, route: `${method} ${route}`, response }];
    }
);

When("each key's api_key token calls every route of tenant-service that is not public", async function (this: BddWorldInterface) {
    calls = [];
    const routes = registeredRoutes().filter((route) => !declares(route, IS_PUBLIC_KEY));
    assert.ok(routes.length > 60, `Only ${routes.length} routes found`);
    for (const keyType of ['secret', 'publishable']) {
        // What Event Ingestion receives for the key: the exchange without a forwarded route.
        const exchanged = await this.agent()
            .get('/internal/validate-token')
            .set('X-Gateway-Secret', process.env['GATEWAY_SHARED_SECRET']!)
            .set('X-Api-Key', rawKeyOf(keyOfType(keyType)));
        assert.strictEqual(exchanged.status, 200, JSON.stringify(exchanged.body));
        const token = (exchanged.body as { token: string }).token;
        for (const route of routes) {
            const url = route.url.replace(/:[A-Za-z]+/g, () => ulid());
            const response = await this.agent()
                [route.method.toLowerCase() as 'get' | 'post' | 'put' | 'patch' | 'delete'](url)
                .set('Authorization', `Bearer ${token}`)
                .set('Idempotency-Key', `us143-${ulid()}`)
                .send({});
            const body = response.body as { error?: { type?: string } };
            calls.push({ key: keyType, route: route.route, status: response.status, type: body.error?.type });
        }
    }
});

// ─── Then ────────────────────────────────────────────────────────────────────

Then('every one of those exchanges is refused with 403', function () {
    const passed = exchanges
        .filter(({ response }) => response.status !== 403)
        .map(({ key, route, response }) => `${key} ${route} → ${response.status}`);
    assert.deepStrictEqual(passed, [], `Not refused:\n${passed.join('\n')}`);
});

Then('every one of those exchanges answers 200 with an api_key token for the key', function () {
    for (const { key, route, response } of exchanges) {
        assert.strictEqual(response.status, 200, `${key} ${route}: ${JSON.stringify(response.body)}`);
        const claims = (response.body as { claims: { source: string; key_type: string; tenant_id: string } }).claims;
        assert.deepStrictEqual([claims.source, claims.key_type, claims.tenant_id], ['api_key', key, theOwner().tenantId]);
    }
});

Then("every one of those calls is refused with 403 by tenant-service's own guard", function () {
    const passed = calls
        .filter(({ status, type }) => status !== 403 || type !== 'authorization_error')
        .map(({ key, route, status, type }) => `${key} ${route} → ${status} ${type}`);
    assert.deepStrictEqual(passed, [], `Not refused:\n${passed.join('\n')}`);
});

Then('the answer is 403 with the typed error model, code authorization_error, a doc_url and a request_id', function () {
    const [{ response }] = exchanges as [(typeof exchanges)[0]];
    assert.strictEqual(response.status, 403);
    const error = (response.body as { error: Record<string, unknown> }).error;
    assert.deepStrictEqual([error['type'], error['code']], ['authorization_error', 'authorization_error']);
    assert.match(String(error['doc_url']), /^https:\/\/.+authorization_error$/);
    assert.ok(error['request_id'], 'No request_id');
});

Then('its message names the routes a key may reach and asks for an OAuth2 dashboard access token instead', function () {
    const [{ response }] = exchanges as [(typeof exchanges)[0]];
    const message = String((response.body as { error: { message: string } }).error.message);
    for (const part of ['/v1/events', '/v1/events/batch', '/v1/sdk/*', 'OAuth2 dashboard access token']) {
        assert.ok(message.includes(part), `"${part}" missing from: ${message}`);
    }
});

Then("tenant-service logged the refusal with the key's last four characters, its type, the tenant and the path", function () {
    const key = rawKeyOf(keyOfType('publishable'));
    const refusals = warnings.filter(([message]) => message === 'API key refused outside ingestion');
    assert.deepStrictEqual(refusals, [
        [
            'API key refused outside ingestion',
            { tenantId: theOwner().tenantId, keyPrefix: key.slice(-4), keyType: 'publishable', path: '/api/v1/campaigns' }
        ]
    ]);
});

Then('no log line holds more of the key than its last four characters', function () {
    const key = rawKeyOf(keyOfType('publishable'));
    const logged = JSON.stringify(warnings) + printed;
    for (const piece of [key, key.slice(0, -4), key.slice(8, 24)]) {
        assert.ok(!logged.includes(piece), `The log holds part of the key: ${piece}`);
    }
});
