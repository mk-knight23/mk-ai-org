/**
 * Canonical JSON serialisation + hashing.
 *
 * Approval integrity depends on this: the operator approves a hash, and the
 * executor re-hashes the payload it is about to act on. If key order or
 * whitespace changed the hash, an attacker could get an approval for payload A
 * and execute payload B. So the encoding must be total and deterministic:
 *
 *  - object keys sorted by UTF-16 code unit (Array.prototype.sort default)
 *  - array order preserved (order is semantic in an array)
 *  - no insignificant whitespace
 *  - `undefined` object properties omitted; `undefined` array slots become null
 *  - non-finite numbers, functions, symbols and bigint are refused, not coerced
 */

import { createHash } from 'node:crypto';
import { CanonicalJsonError } from './errors.ts';

function encode(value: unknown, path: string): string {
  if (value === null) return 'null';

  const type = typeof value;

  if (type === 'string') return JSON.stringify(value);
  if (type === 'boolean') return value === true ? 'true' : 'false';
  if (type === 'number') {
    if (!Number.isFinite(value as number)) {
      throw new CanonicalJsonError(`non-finite number at ${path} cannot be canonicalised`);
    }
    return JSON.stringify(value);
  }
  if (type === 'bigint') {
    throw new CanonicalJsonError(
      `bigint at ${path} cannot be canonicalised; convert to string at the boundary`,
    );
  }
  if (type === 'function' || type === 'symbol' || type === 'undefined') {
    throw new CanonicalJsonError(`${type} at ${path} cannot be canonicalised`);
  }

  if (Array.isArray(value)) {
    const items = value.map((item, i) =>
      item === undefined ? 'null' : encode(item, `${path}[${i}]`),
    );
    return `[${items.join(',')}]`;
  }

  if (value instanceof Date) return JSON.stringify(value.toISOString());

  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort();
  const parts = keys.map(
    (key) => `${JSON.stringify(key)}:${encode(record[key], `${path}.${key}`)}`,
  );
  return `{${parts.join(',')}}`;
}

/** Deterministic JSON text for any approval payload. */
export function canonicalJson(value: unknown): string {
  return encode(value, '$');
}

/** sha256 hex of the canonical JSON encoding. */
export function canonicalHash(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value), 'utf8').digest('hex');
}

/** sha256 hex of a raw string (tokens, file contents, schema text). */
export function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}
