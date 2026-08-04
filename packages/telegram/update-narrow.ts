/**
 * Explicit narrowing helpers for untrusted Telegram update fields.
 * Owner: Team E. Zero dependencies, no I/O.
 *
 * Every inbound field passes through one of these. Nothing in this package
 * indexes into an update without narrowing first.
 */

export function asRecord(value: unknown): Readonly<Record<string, unknown>> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

/** A positive Telegram user id, as a canonical decimal string. */
export function asId(value: unknown): string | null {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return String(value);
  if (typeof value === 'string' && /^[0-9]{1,20}$/.test(value)) return value;
  return null;
}

/** A chat id, which may be negative for groups and channels. */
export function asChatId(value: unknown): string | null {
  if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value);
  if (typeof value === 'string' && /^-?[0-9]{1,20}$/.test(value)) return value;
  return null;
}

export function asText(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}
