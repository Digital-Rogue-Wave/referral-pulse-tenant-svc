/**
 * US1.4.1 — the Owner creates API keys. A fresh tenant with its Owner, signed in through the real exchange with the
 * owner role's tuples in the stand-in Keto. The tenant (with its keys, outbox and audit rows) and the member are deleted
 * afterwards.
 */

import { After, Given, Then, When } from '@cucumber/cucumber';
import assert from 'assert';
import { createHash } from 'crypto';
import * as jwt from 'jsonwebtoken';
import type { Response } from 'supertest';
import { ulid } from 'ulid';

import { ROLE_GRANTS } from '../../../../src/common/auth/authz/permission-catalog';
import { RoleEnum } from '../../../../src/common/enums/role.enum';
import { cleanupTenant, createActiveTenant, ensureMember, fixturesPrisma } from '../../support/db.fixtures';
import { makeHydraUserToken } from '../../support/jwt.helper';
import { ketoChecksFor, setKetoTuples } from '../../support/nock.setup';
import { withPassword } from '../../support/password';
import type { BddWorldInterface } from '../../support/world';
import { API_KEYS } from '../common/api-key.steps';

export interface Created {
    keyType: string;
    label: string;
    response: Response;
}

interface Owner {
    tenantId: string;
    userId: string;
    token: string;
}

let owner: Owner | null = null;
let created: Created[] = [];

/** The keys this scenario created, oldest first (US1.4.2 reuses them). */
export const createdKeys = (): readonly Created[] => created;
/** How many times Keto was asked api_keys:manage while it no longer held it. */
let deniedChecks = 0;

After(
    {
        tags: '@create-api-keys or @revoke-api-keys or @api-keys-refused or @create-connection or @connection-events or @manage-connections or @protected-credentials or @widget-signing-secrets'
    },
    async function () {
        if (owner) {
            const members = await fixturesPrisma.user.findMany({ where: { tenantId: owner.tenantId }, select: { id: true } });
            await fixturesPrisma.userRole.deleteMany({ where: { userId: { in: members.map(({ id }) => id) } } });
            await fixturesPrisma.user.deleteMany({ where: { tenantId: owner.tenantId } });
            await cleanupTenant(owner.tenantId);
        }
        owner = null;
        created = [];
        deniedChecks = 0;
    }
);

export function theOwner(): Owner {
    assert.ok(owner, 'No Owner signed in in this scenario');
    return owner;
}

const subject = (): string => `user:${theOwner().userId}`;
export const rawKeyOf = (entry: Created): string => (entry.response.body as { raw_key: string }).raw_key;
export const idOf = (entry: Created): string => (entry.response.body as { id: string }).id;
const managing = (check: { namespace: string; relation: string }): boolean => check.namespace === 'api_keys' && check.relation === 'manage';

// ─── Given / When ────────────────────────────────────────────────────────────

Given("the Owner of a fresh tenant has signed in, Keto holding the owner role's tuples for them", async function (this: BddWorldInterface) {
    const tenantId = ulid();
    const userId = ulid();
    const kratosIdentityId = `kratos-us141-${userId.toLowerCase()}`;
    await createActiveTenant(tenantId);
    await ensureMember({ tenantId, userId, kratosIdentityId, email: `us141-${userId.toLowerCase()}@acme.com`, role: RoleEnum.OWNER });
    setKetoTuples(`user:${userId}`, tenantId, ROLE_GRANTS[RoleEnum.OWNER]);

    const response = await this.agent()
        .get('/internal/validate-token')
        .set('X-Gateway-Secret', process.env['GATEWAY_SHARED_SECRET']!)
        .set('Authorization', `Bearer ${makeHydraUserToken(kratosIdentityId)}`);
    assert.strictEqual(response.status, 200, `Exchange failed: ${JSON.stringify(response.body)}`);
    const body = response.body as { token?: string; data?: { token?: string } };
    const token = body.token ?? body.data?.token;
    assert.ok(token, 'No internal JWT in the exchange response');
    owner = { tenantId, userId, token };
});

When('the Owner creates a {string} key labelled {string}', async function (this: BddWorldInterface, keyType: string, label: string) {
    const response = await withPassword(theOwner().token, (password) =>
        this.agent()
            .post(API_KEYS)
            .set('Authorization', `Bearer ${theOwner().token}`)
            .set('Idempotency-Key', `us141-${ulid()}`)
            .send({ label, key_type: keyType, password })
    );
    created.push({ keyType, label, response });
});

When('Keto no longer holds api_keys:manage for the Owner', function () {
    const { tenantId, userId } = theOwner();
    setKetoTuples(
        `user:${userId}`,
        tenantId,
        ROLE_GRANTS[RoleEnum.OWNER].filter((permission) => permission !== 'api_keys:manage')
    );
});

When('Keto holds api_keys:manage for the Owner again', function () {
    const { tenantId, userId } = theOwner();
    const asked = ketoChecksFor(`user:${userId}`).filter(managing).length;
    setKetoTuples(`user:${userId}`, tenantId, ROLE_GRANTS[RoleEnum.OWNER]);
    // setKetoTuples starts a fresh record of checks; keep the refused attempt's count for the last assertion.
    deniedChecks = asked;
});

// ─── Then ────────────────────────────────────────────────────────────────────

Then('each creation answered 201 with the full key, rai_live_ for the secret key and rai_pub_ for the publishable one', function () {
    assert.deepStrictEqual(
        created.map((entry) => [entry.response.status, entry.keyType, rawKeyOf(entry)?.slice(0, entry.keyType === 'secret' ? 9 : 8)]),
        [
            [201, 'secret', 'rai_live_'],
            [201, 'publishable', 'rai_pub_']
        ]
    );
    for (const entry of created) {
        assert.ok(rawKeyOf(entry).length > 40, `A short key: ${rawKeyOf(entry)}`);
    }
});

Then(
    'reading each key, alone or in the list, shows its label and the last four characters of the key, never the key',
    async function (this: BddWorldInterface) {
        const list = await this.agent().get(API_KEYS).set('Authorization', `Bearer ${theOwner().token}`);
        assert.strictEqual(list.status, 200, JSON.stringify(list.body));
        for (const entry of created) {
            const raw = rawKeyOf(entry);
            const one = await this.agent()
                .get(`${API_KEYS}/${idOf(entry)}`)
                .set('Authorization', `Bearer ${theOwner().token}`);
            assert.strictEqual(one.status, 200, JSON.stringify(one.body));
            const listed = (list.body as { data: { id: string }[] }).data.find((key) => key.id === idOf(entry));
            for (const read of [one.body as Record<string, unknown>, listed as Record<string, unknown> | undefined]) {
                assert.ok(read, `Key ${idOf(entry)} missing from the list`);
                assert.deepStrictEqual([read['label'], read['key_prefix'], read['key_type']], [entry.label, raw.slice(-4), entry.keyType]);
                assert.ok(!('raw_key' in read) && !('key_hash' in read), `A read exposes the secret: ${JSON.stringify(read)}`);
                assert.ok(!JSON.stringify(read).includes(raw.slice(0, -4)), 'A read carries the key');
            }
        }
    }
);

Then('the stored key_hash is the SHA-256 of the full key and key_prefix its last four characters', async function () {
    const [entry] = created;
    const raw = rawKeyOf(entry!);
    const row = await fixturesPrisma.apiKey.findUniqueOrThrow({ where: { id: idOf(entry!) } });
    assert.deepStrictEqual([row.keyHash, row.keyPrefix], [createHash('sha256').update(raw, 'utf8').digest('hex'), raw.slice(-4)]);
});

Then("the full key appears in no column of the key's row, of the tenant's outbox or of its audit log", async function () {
    const raw = rawKeyOf(created[0]!);
    const { tenantId } = theOwner();
    const stored = JSON.stringify([
        await fixturesPrisma.apiKey.findMany({ where: { tenantId } }),
        await fixturesPrisma.eventOutbox.findMany({ where: { tenantId } }),
        await fixturesPrisma.sideEffectOutbox.findMany({ where: { tenantId } }),
        await fixturesPrisma.auditLog.findMany({ where: { tenantId } })
    ]);
    assert.ok(!stored.includes(raw), 'The full key is stored');
    assert.ok(!stored.includes(raw.slice(0, -4)), 'The key, less its last four characters, is stored');
});

Then("api_key.created was emitted with the key's id, type, last four characters and the Owner as actor", async function () {
    const entry = created[0]!;
    const { tenantId, userId } = theOwner();
    const rows = await fixturesPrisma.eventOutbox.findMany({ where: { tenantId, eventType: 'api_key.created' } });
    assert.strictEqual(rows.length, 1, `api_key.created rows: ${rows.length}`);
    const envelope = rows[0]!.payload as { tenant?: { tenant_id?: string }; properties?: Record<string, unknown> };
    assert.strictEqual(envelope.tenant?.tenant_id, tenantId);
    assert.deepStrictEqual(envelope.properties, {
        key_id: idOf(entry),
        key_type: 'secret',
        key_prefix: rawKeyOf(entry).slice(-4),
        actor: `user:${userId}`
    });
});

Then("the creation is refused with 403 although the Owner's token still lists api_keys:manage", function () {
    const entry = created[created.length - 1]!;
    assert.strictEqual(entry.response.status, 403, JSON.stringify(entry.response.body));
    const perms = (jwt.decode(theOwner().token) as { perms: string[] }).perms;
    assert.ok(perms.includes('api_keys:manage'), 'The token does not list api_keys:manage');
});

Then('no key was stored for the tenant', async function () {
    assert.strictEqual(await fixturesPrisma.apiKey.count({ where: { tenantId: theOwner().tenantId } }), 0);
});

Then('the creation answered 201 and Keto was asked api_keys:manage for each of the two attempts', function () {
    const entry = created[created.length - 1]!;
    assert.strictEqual(entry.response.status, 201, JSON.stringify(entry.response.body));
    const askedNow = ketoChecksFor(subject()).filter(managing).length;
    assert.deepStrictEqual([deniedChecks, askedNow], [1, 1]);
});
