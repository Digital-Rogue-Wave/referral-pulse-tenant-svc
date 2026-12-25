import { hashEmail, hashIp, tenantKeyOf } from './keyed-hash';

const KEY = 'a'.repeat(64);

describe('Hashes of an address (Architecture §8: keyed per tenant, never a plain SHA-256)', () => {
    it('derives the key every other service derives', () => {
        // The same vector is asserted in each service that hashes an address.
        expect(tenantKeyOf(KEY, 'T1')).toBe('f17250fba9f07b42c59a372f6416bdcd4ddad656734d038b4e2acff6a8e4c7a1');
    });

    it('hashes an IP differently in two tenants and on two days, and not at all when there is none', () => {
        const day = new Date('2026-12-24T10:00:00Z');
        const hash = hashIp('203.0.113.7', 'T1', KEY, day);

        expect(hash).toMatch(/^[0-9a-f]{64}$/);
        expect(hashIp('203.0.113.7', 'T1', KEY, new Date('2026-12-24T23:00:00Z'))).toBe(hash);
        expect(hashIp('203.0.113.7', 'T2', KEY, day)).not.toBe(hash);
        expect(hashIp('203.0.113.7', 'T1', KEY, new Date('2026-12-25T10:00:00Z'))).not.toBe(hash);
        expect(hashIp(undefined, 'T1', KEY, day)).toBeNull();
    });

    it('gives one mailbox one hash in a tenant, and another in the next', () => {
        expect(hashEmail(' Ann@Example.com ', 'T1', KEY)).toBe(hashEmail('ann@example.com', 'T1', KEY));
        expect(hashEmail('ann@example.com', 'T2', KEY)).not.toBe(hashEmail('ann@example.com', 'T1', KEY));
    });
});
