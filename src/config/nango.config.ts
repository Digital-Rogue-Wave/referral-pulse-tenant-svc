import { registerAs } from '@nestjs/config';
import { z } from 'zod';

/**
 * Nango holds the provider credentials of most connections (MVP decision of 2026-12-12). Optional at boot: without the
 * key only the connections of those providers fail.
 */
const schema = z.object({
    baseUrl: z.string().url().default('https://api.nango.dev'),
    /** Bearer of the Nango API, from the Nango environment's settings. */
    apiKey: z.string().min(1).optional()
});

export type NangoConfig = z.infer<typeof schema>;

export default registerAs('nango', (): NangoConfig => {
    const result = schema.safeParse({
        baseUrl: process.env.NANGO_BASE_URL || undefined,
        apiKey: process.env.NANGO_API_KEY || undefined
    });

    if (!result.success) {
        throw new Error(`Nango config validation failed: ${result.error.message}`);
    }

    return result.data;
});
