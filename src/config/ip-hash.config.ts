import { registerAs } from '@nestjs/config';

import { z } from 'zod';

/**
 * v5.7 Architecture §8: the address of a request is stored only as a keyed, daily-salted HMAC (`ip_hash`). The platform
 * key, the same as in event-svc; the key of a tenant is derived from it.
 */
const schema = z.object({ key: z.string().regex(/^[0-9a-fA-F]{64}$/, 'IP_HASH_KEY must be 64 hex characters') });

export type IpHashConfig = z.infer<typeof schema>;

export default registerAs('ipHash', (): IpHashConfig => {
    const result = schema.safeParse({ key: process.env.IP_HASH_KEY });

    if (!result.success) {
        throw new Error(`Config validation failed: ${result.error.issues[0]?.message}`);
    }
    return result.data;
});
