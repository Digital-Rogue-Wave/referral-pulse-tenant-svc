/**
 * US1.3.9 — row-level security (v5.2 DB Model §0.8). The catalogue checks read pg_catalog through the privileged
 * fixtures connection; the isolation checks go through the application's own connection (`DatabaseService`, the
 * RLS-bound role), with and without a tenant in the request context. Companies are signed up with the `bdd-bp-` slug,
 * so `billing-plan.steps.ts` removes them.
 */

import { After, Given, Then, When } from '@cucumber/cucumber';
import assert from 'assert';
import { randomUUID } from 'crypto';
import pg from 'pg';

import { DatabaseService } from '../../../../src/database/database.service';
import { TenantContextService } from '../../../../src/common/tenant-aware/tenant-context.service';
import { getTestApp } from '../../support/app.bootstrap';
import { fixturesPrisma } from '../../support/db.fixtures';
import type { BddWorldInterface } from '../../support/world';

type Row = Record<string, unknown>;

let companies: string[] = [];
let listed: { tenantId: string }[] = [];

const catalog = <T extends Row>(sql: string): Promise<T[]> => fixturesPrisma.$queryRawUnsafe<T[]>(sql);

/** A plain connection as the application role, outside Prisma, so no tenant setting is made for it. */
async function asApplicationRole<T>(work: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await client.connect();
    try {
        return await work(client);
    } finally {
        await client.end();
    }
}

async function signUp(world: BddWorldInterface): Promise<string> {
    const identityId = `kratos-bdd-rls-${randomUUID()}`;
    const response = await world
        .agent()
        .post('/api/v1/webhook/ory/signup')
        .set('x-ory-api-key', String(process.env['ORY_WEBHOOK_API_KEY']))
        .send({
            identity: {
                id: identityId,
                traits: { email: `${identityId}@acme.com`, tenantName: `bdd-bp rls ${randomUUID().slice(0, 8)}`, company: { country: 'DE' } }
            }
        });
    assert.strictEqual(response.status, 201, `Sign-up failed: ${JSON.stringify(response.body)}`);
    return (response.body as { tenant_id: string }).tenant_id;
}

/** The test table AC3 creates; dropped after each scenario. */
const PROBE_TABLE = 'bdd_rls_probe';

After({ tags: '@row-level-security' }, async function () {
    await fixturesPrisma.$executeRawUnsafe(`DROP TABLE IF EXISTS ${PROBE_TABLE}`);
});

/**
 * The migration check: every table with a tenant_id column must have row-level security enabled and forced and the
 * tenant_isolation policy. Returns the tables that fail it, with what is missing.
 */
async function unprotectedTables(): Promise<string[]> {
    const rows = await catalog<{ table_name: string; enabled: boolean; forced: boolean; isolated: boolean }>(`
        SELECT c.relname AS table_name, c.relrowsecurity AS enabled, c.relforcerowsecurity AS forced,
               EXISTS (SELECT 1 FROM pg_policies p WHERE p.schemaname = 'public' AND p.tablename = c.relname
                       AND p.policyname = 'tenant_isolation') AS isolated
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind = 'r'
          AND EXISTS (SELECT 1 FROM information_schema.columns col
                      WHERE col.table_schema = 'public' AND col.table_name = c.relname AND col.column_name = 'tenant_id')`);
    assert.ok(rows.length > 0, 'no tenant-scoped table found');
    return rows
        .filter((r) => !r.enabled || !r.forced || !r.isolated)
        .map(
            (r) =>
                `${r.table_name}${r.enabled ? '' : ' (not enabled)'}${r.forced ? '' : ' (not forced)'}${r.isolated ? '' : ' (no tenant_isolation)'}`
        );
}

/** The tenant-scoped tables with how many rows they hold and how many of those are platform rows (tenant_id null). */
const tenantTables = (): Promise<{ table_name: string; nullable: boolean }[]> =>
    catalog(`
        SELECT col.table_name, col.is_nullable = 'YES' AS nullable FROM information_schema.columns col
        JOIN information_schema.tables t ON t.table_schema = col.table_schema AND t.table_name = col.table_name AND t.table_type = 'BASE TABLE'
        WHERE col.table_schema = 'public' AND col.column_name = 'tenant_id' ORDER BY col.table_name`);

Then('every table with a tenant_id column has row-level security enabled and forced', async function () {
    const unprotected = (await unprotectedTables()).filter((table) => / \(not (enabled|forced)\)/.test(table));
    assert.deepStrictEqual(unprotected, [], `tables without forced row-level security: ${unprotected.join(', ')}`);
});

Then('each of them has the tenant_isolation policy', async function () {
    const missing = (await unprotectedTables()).filter((table) => table.includes('(no tenant_isolation)'));
    assert.deepStrictEqual(missing, []);
});

Then('each table whose tenant_id may be null also has the platform_rows_read policy, for reads only', async function () {
    const nullable = (await tenantTables()).filter((t) => t.nullable).map((t) => t.table_name);
    assert.ok(nullable.length > 0, 'no table with a nullable tenant_id (plans and files are expected)');
    const policies = await catalog<{ tablename: string; cmd: string; qual: string }>(`
        SELECT tablename, cmd, qual FROM pg_policies WHERE schemaname = 'public' AND policyname = 'platform_rows_read'`);
    assert.deepStrictEqual(
        nullable.map((table) => {
            const policy = policies.find((p) => p.tablename === table);
            return `${table}: ${policy ? `${policy.cmd} ${policy.qual}` : 'none'}`;
        }),
        nullable.map((table) => `${table}: SELECT (tenant_id IS NULL)`)
    );
});

Then('the application connection is neither a superuser nor allowed to bypass row-level security', async function () {
    const [role] = await asApplicationRole(
        async (client) => (await client.query('SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user')).rows
    );
    assert.deepStrictEqual(role, { rolsuper: false, rolbypassrls: false });
});

Then("a query on every tenant-scoped table without a tenant setting returns only the platform rows, never a tenant's", async function () {
    const tables = await tenantTables();
    const expected: string[] = [];
    let tenantRows = 0;
    for (const { table_name: table } of tables) {
        const [counts] = await catalog<{ tenant: bigint; platform: bigint }>(
            `SELECT count(*) FILTER (WHERE tenant_id IS NOT NULL) AS tenant, count(*) FILTER (WHERE tenant_id IS NULL) AS platform FROM "${table}"`
        );
        tenantRows += Number(counts!.tenant);
        expected.push(`${table}: ${Number(counts!.platform)}`);
    }
    assert.ok(tenantRows > 0, 'the check needs tenant rows in the database');
    const seen = await asApplicationRole(async (client) => {
        const lines: string[] = [];
        for (const { table_name: table } of tables) {
            lines.push(`${table}: ${Number((await client.query(`SELECT count(*) AS n FROM "${table}"`)).rows[0].n)}`);
        }
        return lines;
    });
    assert.deepStrictEqual(seen, expected);
});

Given('a new table with a tenant_id column is created without row-level security', async function () {
    await fixturesPrisma.$executeRawUnsafe(`CREATE TABLE ${PROBE_TABLE} (id varchar(26) PRIMARY KEY, tenant_id varchar(26) NOT NULL)`);
});

Then('the migration check names that table as unprotected', async function () {
    assert.deepStrictEqual(await unprotectedTables(), [`${PROBE_TABLE} (not enabled) (not forced) (no tenant_isolation)`]);
});

When("the table's row-level security is enabled and forced with the tenant_isolation policy", async function () {
    for (const statement of [
        `ALTER TABLE ${PROBE_TABLE} ENABLE ROW LEVEL SECURITY`,
        `ALTER TABLE ${PROBE_TABLE} FORCE ROW LEVEL SECURITY`,
        `CREATE POLICY tenant_isolation ON ${PROBE_TABLE} USING (tenant_id = current_setting('app.tenant_id', true)) WITH CHECK (tenant_id = current_setting('app.tenant_id', true))`
    ]) {
        await fixturesPrisma.$executeRawUnsafe(statement);
    }
});

Then('the migration check finds no unprotected table', async function () {
    assert.deepStrictEqual(await unprotectedTables(), []);
});

Given('two companies have signed up', async function (this: BddWorldInterface) {
    companies = [await signUp(this), await signUp(this)];
});

When("the first company's request lists users with no tenant filter", async function () {
    const prisma = getTestApp().get(DatabaseService);
    // The app's own context service: the same AsyncLocalStorage the connection pool reads.
    listed = await getTestApp()
        .get(TenantContextService)
        .runWithContext({ tenantId: companies[0] }, async () => await prisma.user.findMany({ select: { tenantId: true } }));
});

Then('every row returned belongs to the first company', function () {
    assert.ok(listed.length > 0, 'the first company has its Owner');
    assert.deepStrictEqual([...new Set(listed.map((r) => r.tenantId))], [companies[0]]);
});

Then("the second company's users are not among them", async function () {
    const second = await fixturesPrisma.user.count({ where: { tenantId: companies[1] } });
    assert.ok(second > 0, 'the second company has its Owner');
    assert.ok(!listed.some((r) => r.tenantId === companies[1]));
});
