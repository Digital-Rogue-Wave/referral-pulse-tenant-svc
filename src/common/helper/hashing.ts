import { createHash } from 'crypto';

/** SHA-256 hex of a secret or identifier — for lookups and references that must never hold the raw value. */
export const sha256Hex = (value: string): string => createHash('sha256').update(value, 'utf8').digest('hex');
