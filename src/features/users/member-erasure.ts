import type { Prisma } from '@prisma-gen/generated/client';

import { hashEmail } from '@common/helper/keyed-hash';

/**
 * Replacement values for an erased operator (API Contract §8.3: PII is anonymised in place). The row
 * keeps its id so audit rows and other services' references stay valid; nothing left on it identifies a
 * person. The placeholder address uses the reserved `.invalid` TLD, so it can never be delivered.
 */
export function erasedMemberData({ id, tenantId }: { id: string; tenantId: string }, erasedAt: Date, emailHashKey: string): Prisma.UserUpdateInput {
    const email = `erased-${id.toLowerCase()}@erased.invalid`;
    return {
        email,
        emailHash: hashEmail(email, tenantId, emailHashKey),
        name: null,
        kratosIdentityId: `erased:${id}`,
        status: 'disabled',
        deletedAt: erasedAt
    };
}

/** True when the operator record was already erased (a retried erasure is a no-op). */
export const isErasedMember = (user: { kratosIdentityId: string | null }): boolean => user.kratosIdentityId?.startsWith('erased:') ?? false;
