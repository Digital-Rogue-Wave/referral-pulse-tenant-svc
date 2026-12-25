import { PrismaPg } from '@prisma/adapter-pg';
import dotenv from 'dotenv';
import path from 'path';
import pg from 'pg';

import { hashEmail } from '../common/helper/keyed-hash';
import { PrismaClient } from './generated/client';

/**
 * v5.7 Architecture §8: a member's email hash uses the key of their tenant, where the stored ones were plain SHA-256. Run
 * once with the release, safe to run again. The consent registry keeps no address, so its older rows cannot be recomputed.
 */
dotenv.config({ path: path.resolve(process.cwd(), `.env.${process.env.NODE_ENV || 'development'}`) });
dotenv.config();

const BATCH = 500;

const { DATABASE_PRIVILEGED_URL: connectionString, INVITATION_EMAIL_HASH_KEY: platformKey } = process.env;
if (!connectionString || !platformKey) {
    throw new Error('DATABASE_PRIVILEGED_URL and INVITATION_EMAIL_HASH_KEY are required');
}
const prisma = new PrismaClient({ adapter: new PrismaPg(new pg.Pool({ connectionString })) });

const page = (after: string) =>
    prisma.user.findMany({
        where: { id: { gt: after } },
        select: { id: true, tenantId: true, email: true, emailHash: true },
        orderBy: { id: 'asc' },
        take: BATCH
    });

async function main(key: string): Promise<void> {
    let changed = 0;
    for (let rows = await page(''); rows.length > 0; rows = await page(rows.at(-1)!.id)) {
        for (const { id, tenantId, email, emailHash: stored } of rows) {
            const emailHash = hashEmail(email, tenantId, key);
            if (emailHash !== stored) {
                await prisma.user.update({ where: { id }, data: { emailHash } });
                changed += 1;
            }
        }
    }
    console.log(`Email hashes recomputed: ${changed} members.`);
}

main(platformKey)
    .catch((error) => {
        console.error(error);
        process.exitCode = 1;
    })
    .finally(() => prisma.$disconnect());
