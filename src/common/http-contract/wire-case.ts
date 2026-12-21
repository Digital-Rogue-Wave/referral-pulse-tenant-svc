/**
 * Key-case conversion at the HTTP boundary (API Contract §1: `snake_case` for all fields and query
 * parameters). Services and DTOs stay camelCase; the wire is snake_case. Only object keys change — values,
 * dates, buffers and decimals pass through untouched.
 */

/**
 * Wire names the case rule cannot derive: a digit after a letter stays joined (`line1`), but the v5.3 API spells the
 * trailing-12-month referral ARR `referral_arr_12m`.
 */
const WIRE_NAMES: Readonly<Record<string, string>> = { referralArr12m: 'referral_arr_12m' };

export const toSnakeCase = (key: string): string =>
    WIRE_NAMES[key] ??
    key
        .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
        .replace(/([A-Z])([A-Z][a-z])/g, '$1_$2')
        .toLowerCase();

export const toCamelCase = (key: string): string => key.replace(/_([a-z0-9])/g, (_match, char: string) => char.toUpperCase());

/** Objects whose keys are data, not structure (dates, binary, Prisma decimals, collections). */
function isOpaque(value: object): boolean {
    return (
        value instanceof Date ||
        Buffer.isBuffer(value) ||
        value instanceof Map ||
        value instanceof Set ||
        ArrayBuffer.isView(value) ||
        (typeof (value as { toFixed?: unknown }).toFixed === 'function' && typeof (value as { d?: unknown }).d !== 'undefined')
    );
}

/**
 * Fields whose value is a map keyed by someone else's names: v5.7 API §3.16 `attribute_mapping` maps CRM property names
 * (`hs_lead_status`, `address_2`, Pipedrive field hashes) to attribute keys, and renaming them would map nothing.
 */
const DATA_KEYED_FIELDS: ReadonlySet<string> = new Set(['attribute_mapping', 'attributeMapping']);

function convertKeys(value: unknown, convert: (key: string) => string): unknown {
    if (Array.isArray(value)) {
        return value.map((item) => convertKeys(item, convert));
    }
    if (value === null || typeof value !== 'object' || isOpaque(value)) {
        return value;
    }
    const source = typeof (value as { toJSON?: unknown }).toJSON === 'function' ? (value as { toJSON: () => unknown }).toJSON() : value;
    if (source === null || typeof source !== 'object') {
        return source;
    }
    return Object.fromEntries(
        Object.entries(source).map(([key, inner]) => [convert(key), DATA_KEYED_FIELDS.has(key) ? inner : convertKeys(inner, convert)])
    );
}

export const snakeCaseKeys = (value: unknown): unknown => convertKeys(value, toSnakeCase);
export const camelCaseKeys = (value: unknown): unknown => convertKeys(value, toCamelCase);
