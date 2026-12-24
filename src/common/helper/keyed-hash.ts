import { createHmac } from 'crypto';

const keyed = (hexKey: string, value: string): string => createHmac('sha256', Buffer.from(hexKey, 'hex')).update(value, 'utf8').digest('hex');

/**
 * v5.7 Architecture §8: every stored hash of an email or an IP uses a key derived per tenant from the platform's, so one
 * person hashes differently in two tenants. Every service that hashes an address derives it exactly this way.
 */
export const tenantKeyOf = (platformKey: string, tenantId: string): string => keyed(platformKey, `tenant:${tenantId}`);

/**
 * The keyed, daily-salted hash of a request's address (Event Model §2.5 `ip_hash`), as event-svc computes it: it links
 * one tenant's requests of one day, and nothing longer.
 */
export const hashIp = (ip: string | undefined, tenantId: string, platformKey: string, now = new Date()): string | null => {
    if (!ip) {
        return null;
    }
    const daySalt = keyed(tenantKeyOf(platformKey, tenantId), now.toISOString().slice(0, 10));
    return keyed(daySalt, ip);
};

/** Case-insensitive, so one address always maps to one hash within a tenant. */
export const hashEmail = (email: string, tenantId: string, platformKey: string): string =>
    keyed(tenantKeyOf(platformKey, tenantId), email.trim().toLowerCase());
