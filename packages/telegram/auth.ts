/**
 * Telegram webhook authentication, operator allowlist, and update de-duplication.
 * Owner: Team E (E1 + E6). Zero dependencies beyond node:crypto.
 *
 * Fail-closed rules enforced here:
 *  - An unset or empty TELEGRAM_ALLOWED_USER_IDS authorizes NOBODY.
 *  - A missing, too-short, or mismatched webhook secret rejects the request.
 *  - An unauthorized sender receives one fixed string that leaks nothing.
 */

import { createHash, timingSafeEqual } from 'node:crypto';

export const TELEGRAM_SECRET_HEADER = 'x-telegram-bot-api-secret-token';

/** Telegram accepts 1..256 chars; we refuse anything weaker than this. */
export const MIN_WEBHOOK_SECRET_LENGTH = 16;
export const MAX_WEBHOOK_SECRET_LENGTH = 256;

/** Largest webhook body we will read. Telegram updates are far smaller. */
export const MAX_WEBHOOK_BODY_BYTES = 1_000_000;

/**
 * The ONLY thing an unauthorized sender is ever told.
 * Contains no command list, no task ids, no version, no service names, and no
 * hint that an allowlist exists. Do not make this message more helpful.
 */
export const UNAUTHORIZED_MESSAGE = 'Unavailable.';

export const WEBHOOK_FAILURE_REASONS = [
  'missing_header',
  'secret_not_configured',
  'secret_too_short',
  'token_mismatch',
  'empty_body',
  'body_too_large',
] as const;
export type WebhookFailureReason = (typeof WEBHOOK_FAILURE_REASONS)[number];

export type WebhookValidation =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: WebhookFailureReason };

export type HeaderBag = Readonly<Record<string, string | readonly string[] | undefined>>;

function readHeader(headers: HeaderBag, name: string): string | undefined {
  const wanted = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() !== wanted) continue;
    const value = headers[key];
    if (value === undefined) return undefined;
    return Array.isArray(value) ? value[0] : (value as string);
  }
  return undefined;
}

/**
 * Length-independent constant-time comparison.
 * Both sides are hashed to a fixed 32 bytes first so timingSafeEqual never
 * throws on unequal lengths and no length information leaks.
 */
export function timingSafeCompare(a: string, b: string): boolean {
  const da = createHash('sha256').update(a, 'utf8').digest();
  const db = createHash('sha256').update(b, 'utf8').digest();
  return timingSafeEqual(da, db);
}

/**
 * Validates the shared-secret header alone, so the server can reject an
 * unauthenticated caller before reading its body.
 */
export function validateSecretHeader(
  headers: HeaderBag,
  secret: string | undefined,
): WebhookValidation {
  if (secret === undefined || secret.length === 0) {
    return { ok: false, reason: 'secret_not_configured' };
  }
  if (secret.length < MIN_WEBHOOK_SECRET_LENGTH || secret.length > MAX_WEBHOOK_SECRET_LENGTH) {
    return { ok: false, reason: 'secret_too_short' };
  }
  const presented = readHeader(headers, TELEGRAM_SECRET_HEADER);
  if (presented === undefined) return { ok: false, reason: 'missing_header' };
  if (presented.length === 0 || presented.length > MAX_WEBHOOK_SECRET_LENGTH) {
    return { ok: false, reason: 'token_mismatch' };
  }
  if (!timingSafeCompare(presented, secret)) {
    return { ok: false, reason: 'token_mismatch' };
  }
  return { ok: true };
}

/**
 * Validates one inbound webhook request.
 * `body` is checked for presence and size only — Telegram does not sign bodies,
 * so the secret header is the sole authenticator.
 */
export function validateWebhookRequest(
  headers: HeaderBag,
  body: string,
  secret: string | undefined,
): WebhookValidation {
  const header = validateSecretHeader(headers, secret);
  if (!header.ok) return header;
  if (Buffer.byteLength(body, 'utf8') > MAX_WEBHOOK_BODY_BYTES) {
    return { ok: false, reason: 'body_too_large' };
  }
  if (body.trim().length === 0) return { ok: false, reason: 'empty_body' };
  return { ok: true };
}

/**
 * Parses TELEGRAM_ALLOWED_USER_IDS. Only bare positive integers are accepted.
 * Anything else (empty, blank, non-numeric, negative, float) is dropped.
 * An empty result means the bot answers nobody.
 */
export function parseAllowlist(raw: string | undefined): readonly string[] {
  if (raw === undefined) return Object.freeze([]);
  const seen = new Set<string>();
  for (const part of raw.split(',')) {
    const trimmed = part.trim();
    if (!/^[0-9]{1,20}$/.test(trimmed)) continue;
    if (/^0+$/.test(trimmed)) continue;
    seen.add(String(BigInt(trimmed)));
  }
  return Object.freeze([...seen]);
}

/** True only when the id appears in a non-empty allowlist. Never fails open. */
export function isAuthorized(
  userId: string | number | undefined | null,
  allowlist: readonly string[],
): boolean {
  if (allowlist.length === 0) return false;
  if (userId === undefined || userId === null) return false;
  const normalized = String(userId).trim();
  if (!/^[0-9]{1,20}$/.test(normalized)) return false;
  return allowlist.includes(String(BigInt(normalized)));
}

export interface BoundedSeenSet {
  /** Records the key. Returns true when it is new, false when already seen. */
  readonly record: (key: string | number) => boolean;
  readonly has: (key: string | number) => boolean;
  readonly size: () => number;
  readonly capacity: number;
}

export const DEFAULT_SEEN_CAPACITY = 5_000;

/**
 * Bounded insertion-ordered seen-set (LRU by insertion).
 * Memory cannot grow without limit: at most `capacity` keys are retained and
 * the oldest key is evicted on overflow.
 */
export function createSeenSet(capacity: number = DEFAULT_SEEN_CAPACITY): BoundedSeenSet {
  if (!Number.isInteger(capacity) || capacity < 1) {
    throw new RangeError('seen-set capacity must be a positive integer');
  }
  const store = new Map<string, true>();

  const normalize = (key: string | number): string => String(key);

  return Object.freeze({
    capacity,
    has: (key: string | number) => store.has(normalize(key)),
    size: () => store.size,
    record: (key: string | number) => {
      const k = normalize(key);
      if (store.has(k)) return false;
      store.set(k, true);
      while (store.size > capacity) {
        const oldest = store.keys().next();
        if (oldest.done === true) break;
        store.delete(oldest.value);
      }
      return true;
    },
  });
}

export interface RefusalGate {
  /** True when a refusal should actually be sent to this chat. */
  readonly shouldNotify: (chatId: string | number) => boolean;
  readonly size: () => number;
}

export const DEFAULT_REFUSAL_GATE_CAPACITY = 500;

/**
 * Answers an unauthorized chat at most once, so a spammer cannot make the bot
 * generate unbounded outbound traffic. Bounded like the seen-set.
 */
export function createRefusalGate(capacity: number = DEFAULT_REFUSAL_GATE_CAPACITY): RefusalGate {
  const seen = createSeenSet(capacity);
  return Object.freeze({
    shouldNotify: (chatId: string | number) => seen.record(chatId),
    size: () => seen.size(),
  });
}
