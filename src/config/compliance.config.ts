import { registerAs } from '@nestjs/config';

import { z } from 'zod';

const schema = z.object({
    /**
     * 64 hex characters: the platform's HMAC key for email hashes on the bus and at rest (Event Model §4.2), the same
     * value as event-service and referral-workflow-service. A data-subject request is matched on it, so without the key
     * an erasure would leave every invitation and claim addressed to the person behind.
     */
    emailHashKey: z.string().regex(/^[0-9a-fA-F]{64}$/, 'must be 64 hex characters')
});

export type ComplianceConfig = z.infer<typeof schema>;

export default registerAs('compliance', (): ComplianceConfig => {
    const result = schema.safeParse({ emailHashKey: process.env.INVITATION_EMAIL_HASH_KEY });

    if (!result.success) {
        throw new Error(`Compliance config validation failed: INVITATION_EMAIL_HASH_KEY ${result.error.issues[0]?.message ?? 'is invalid'}`);
    }
    return result.data;
});
