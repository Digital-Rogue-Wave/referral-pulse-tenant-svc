/**
 * Actions announced even when no live Keto check stood before them: R-CPL-02 ("erasure.completed — audit.logged with
 * per-service receipts") and every Super Admin access to tenant data (v5.3 Event Model §5.12).
 */
const ALWAYS_ANNOUNCED: ReadonlySet<string> = new Set(['erasure.completed', 'super_admin.read', 'super_admin.write']);

/** §5.12: `audit.logged` is published for every Keto-live action, every Super Admin access, every bounded AI write. */
export function isAnnounced(action: string, liveChecked: boolean): boolean {
    return liveChecked || ALWAYS_ANNOUNCED.has(action);
}

/** Property names that hold a credential; their values never reach `before` / `after` (US1.9.1 AC2, §5.12 "redacted"). */
const SECRET_KEY = /(secret|password|passphrase|token|credential|private_key|api_key$|^key$|authorization|cookie|^export_url$)/i;
/** Names about a credential, not the credential itself: when it was rotated, its id, its last 4, its kind. */
const ABOUT_A_SECRET = /(_at|_until|_id|_ids|_kid|_prefix|_count|_type|_status)$/i;
export const REDACTED = '[redacted]';

/** A copy of a `before` / `after` value with every credential-named property replaced, at any depth. */
export function redactSecrets<T>(value: T): T {
    if (Array.isArray(value)) {
        return value.map((item: unknown) => redactSecrets(item)) as T;
    }
    if (typeof value !== 'object' || value === null || value instanceof Date) {
        return value;
    }
    return Object.fromEntries(
        Object.entries(value as Record<string, unknown>).map(([key, inner]) => [
            key,
            SECRET_KEY.test(key) && !ABOUT_A_SECRET.test(key) && inner !== null && inner !== undefined ? REDACTED : redactSecrets(inner)
        ])
    ) as T;
}
