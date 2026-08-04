/**
 * Telegram approval card rendering and one-time-token callback verification.
 * Owner: Team E (E4). Zero dependencies beyond node:crypto.
 *
 * Binding rule: approving a card approves exactly the payload whose sha256 is
 * printed on it — full 64 hex characters, never truncated. The hash is computed
 * over the canonical JSON of the REAL payload, so a redacted display value can
 * never weaken the binding.
 *
 * A card must never contain a secret, an env value, or a raw credential. Fields
 * whose NAME looks sensitive are redacted for display and reported in warnings.
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { APPROVAL_TTL_SECONDS, TOKEN_BYTES } from '../contracts/approval.ts';
import type { ApprovalAction, ApprovalFailureReason, ApprovalRecord } from '../contracts/approval.ts';
import type { RiskLevel } from '../contracts/task.ts';
import { escapeMarkdownV2, redactSecrets, stripControlCharacters } from './formatter.ts';
import { isAuthorized } from './auth.ts';

export const APPROVAL_DECISIONS = ['approve', 'reject', 'cancel'] as const;
export type ApprovalDecision = (typeof APPROVAL_DECISIONS)[number];

export const CALLBACK_VERSION = '1';
export const CALLBACK_SEPARATOR = '|';
/** Telegram limit for callback_data. */
export const TELEGRAM_CALLBACK_DATA_MAX_BYTES = 64;
/** base64url length of TOKEN_BYTES random bytes. */
export const TOKEN_TEXT_LENGTH = Math.ceil((TOKEN_BYTES * 4) / 3);

const DECISION_CODE: Readonly<Record<ApprovalDecision, string>> = Object.freeze({
  approve: 'a',
  reject: 'r',
  cancel: 'c',
});
const CODE_DECISION: Readonly<Record<string, ApprovalDecision>> = Object.freeze({
  a: 'approve',
  r: 'reject',
  c: 'cancel',
});

export const IST_OFFSET_MINUTES = 330;

const SECRET_FIELD_PATTERN =
  /(token|secret|password|passwd|pwd|api[_-]?key|apikey|credential|private[_-]?key|session|cookie|bearer|signature|^key$|_key$)/i;

const MAX_PAYLOAD_FIELDS = 24;
const MAX_VALUE_CHARS = 140;
const MAX_DEPTH = 4;

// ---------------------------------------------------------------------------
// Canonical JSON + hashing
// ---------------------------------------------------------------------------

/**
 * Deterministic JSON: object keys sorted by UTF-16 code unit, no insignificant
 * whitespace. The same payload always produces the same string on every host.
 */
export function canonicalJson(value: unknown): string {
  return encode(value, 0);
}

function encode(value: unknown, depth: number): string {
  if (depth > 32) throw new RangeError('canonicalJson: payload nested too deeply');
  if (value === null) return 'null';
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  const kind = typeof value;
  if (kind === 'boolean') return value === true ? 'true' : 'false';
  if (kind === 'number') {
    if (!Number.isFinite(value as number)) {
      throw new TypeError('canonicalJson: non-finite number');
    }
    return JSON.stringify(value);
  }
  if (kind === 'string') return JSON.stringify(value);
  if (kind === 'bigint') throw new TypeError('canonicalJson: bigint is not representable');
  if (kind === 'function' || kind === 'symbol' || kind === 'undefined') {
    throw new TypeError(`canonicalJson: ${kind} is not representable`);
  }
  if (Array.isArray(value)) {
    const items = value.map((item) => (item === undefined ? 'null' : encode(item, depth + 1)));
    return `[${items.join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort();
  const parts = keys.map((key) => `${JSON.stringify(key)}:${encode(record[key], depth + 1)}`);
  return `{${parts.join(',')}}`;
}

export function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

/** Full, untruncated sha256 hex of the canonical payload. */
export function payloadHash(payload: unknown): string {
  return sha256Hex(canonicalJson(payload));
}

// ---------------------------------------------------------------------------
// Tokens and callback data
// ---------------------------------------------------------------------------

export function generateApprovalToken(): string {
  return randomBytes(TOKEN_BYTES).toString('base64url');
}

export function hashToken(token: string): string {
  return sha256Hex(token);
}

export function buildCallbackData(decision: ApprovalDecision, token: string): string {
  const data = [CALLBACK_VERSION, DECISION_CODE[decision], token].join(CALLBACK_SEPARATOR);
  if (Buffer.byteLength(data, 'utf8') > TELEGRAM_CALLBACK_DATA_MAX_BYTES) {
    throw new RangeError('callback_data exceeds the Telegram 64-byte limit');
  }
  return data;
}

export type CallbackParse =
  | { readonly ok: true; readonly decision: ApprovalDecision; readonly token: string }
  | { readonly ok: false; readonly reason: 'malformed' };

export function parseCallbackData(raw: unknown): CallbackParse {
  if (typeof raw !== 'string') return { ok: false, reason: 'malformed' };
  if (Buffer.byteLength(raw, 'utf8') > TELEGRAM_CALLBACK_DATA_MAX_BYTES) {
    return { ok: false, reason: 'malformed' };
  }
  const parts = raw.split(CALLBACK_SEPARATOR);
  if (parts.length !== 3) return { ok: false, reason: 'malformed' };
  const [version, code, token] = parts as [string, string, string];
  if (version !== CALLBACK_VERSION) return { ok: false, reason: 'malformed' };
  const decision = CODE_DECISION[code];
  if (decision === undefined) return { ok: false, reason: 'malformed' };
  if (token.length !== TOKEN_TEXT_LENGTH) return { ok: false, reason: 'malformed' };
  if (!/^[A-Za-z0-9_-]+$/.test(token)) return { ok: false, reason: 'malformed' };
  return { ok: true, decision, token };
}

// ---------------------------------------------------------------------------
// IST timestamps (fixed UTC+05:30 — India has no DST, so no ICU dependency)
// ---------------------------------------------------------------------------

function pad(value: number, width: number): string {
  return String(value).padStart(width, '0');
}

export function formatIst(input: string | Date): string {
  const date = input instanceof Date ? input : new Date(input);
  const ms = date.getTime();
  if (!Number.isFinite(ms)) throw new TypeError('formatIst: invalid date');
  const shifted = new Date(ms + IST_OFFSET_MINUTES * 60_000);
  const stamp =
    `${shifted.getUTCFullYear()}-${pad(shifted.getUTCMonth() + 1, 2)}-${pad(shifted.getUTCDate(), 2)}` +
    ` ${pad(shifted.getUTCHours(), 2)}:${pad(shifted.getUTCMinutes(), 2)}:${pad(shifted.getUTCSeconds(), 2)}`;
  return `${stamp} IST (UTC+05:30)`;
}

export function expiryFromNow(now: Date, ttlSeconds: number = APPROVAL_TTL_SECONDS): string {
  return new Date(now.getTime() + ttlSeconds * 1_000).toISOString();
}

// ---------------------------------------------------------------------------
// Payload display redaction
// ---------------------------------------------------------------------------

export interface RedactedPayload {
  readonly display: readonly { readonly key: string; readonly value: string }[];
  readonly redactedFields: readonly string[];
  readonly truncated: boolean;
}

function renderScalar(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (value instanceof Date) return value.toISOString();
  return canonicalJson(value);
}

/** Flattens a payload for display, redacting any value under a sensitive key. */
export function redactPayloadForDisplay(payload: Readonly<Record<string, unknown>>): RedactedPayload {
  const display: { key: string; value: string }[] = [];
  const redactedFields: string[] = [];
  let truncated = false;

  const walk = (record: Readonly<Record<string, unknown>>, prefix: string, depth: number): void => {
    for (const key of Object.keys(record).sort()) {
      if (display.length >= MAX_PAYLOAD_FIELDS) {
        truncated = true;
        return;
      }
      const path = prefix === '' ? key : `${prefix}.${key}`;
      const value = record[key];
      if (SECRET_FIELD_PATTERN.test(key)) {
        redactedFields.push(path);
        display.push({ key: path, value: '[REDACTED]' });
        continue;
      }
      const isPlainObject =
        typeof value === 'object' &&
        value !== null &&
        !Array.isArray(value) &&
        !(value instanceof Date);
      if (isPlainObject && depth < MAX_DEPTH) {
        walk(value as Record<string, unknown>, path, depth + 1);
        continue;
      }
      let rendered = redactSecrets(stripControlCharacters(renderScalar(value)));
      if (rendered.length > MAX_VALUE_CHARS) {
        rendered = `${rendered.slice(0, MAX_VALUE_CHARS)}...`;
        truncated = true;
      }
      display.push({ key: path, value: rendered });
    }
  };

  walk(payload, '', 0);
  return Object.freeze({
    display: Object.freeze(display),
    redactedFields: Object.freeze(redactedFields),
    truncated,
  });
}

// ---------------------------------------------------------------------------
// Card rendering
// ---------------------------------------------------------------------------

export interface InlineKeyboardButton {
  readonly text: string;
  readonly callback_data: string;
}

export interface InlineKeyboardMarkup {
  readonly inline_keyboard: readonly (readonly InlineKeyboardButton[])[];
}

export interface ApprovalCardInput {
  readonly task_id: string;
  readonly action: ApprovalAction;
  /** The exact action, written for a human. Shown verbatim. */
  readonly description: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly risk: RiskLevel;
  /** ISO timestamp. Rendered in IST. */
  readonly expires_at: string;
  /**
   * Who asked. For machine-initiated approvals this is the agent/worker id, NOT
   * the operator — that is what makes the no-self-approval rule enforceable.
   */
  readonly requested_by: string;
  /** One raw one-time token per button. Only the hashes are ever stored. */
  readonly tokens: Readonly<Record<ApprovalDecision, string>>;
}

export interface RenderedApprovalCard {
  readonly text: string;
  readonly parse_mode: 'MarkdownV2';
  readonly reply_markup: InlineKeyboardMarkup;
  readonly payload_hash: string;
  readonly warnings: readonly string[];
}

export function buildApprovalKeyboard(
  tokens: Readonly<Record<ApprovalDecision, string>>,
): InlineKeyboardMarkup {
  return Object.freeze({
    inline_keyboard: Object.freeze([
      Object.freeze([
        Object.freeze({ text: 'Approve', callback_data: buildCallbackData('approve', tokens.approve) }),
        Object.freeze({ text: 'Reject', callback_data: buildCallbackData('reject', tokens.reject) }),
      ]),
      Object.freeze([
        Object.freeze({ text: 'Cancel task', callback_data: buildCallbackData('cancel', tokens.cancel) }),
      ]),
    ]),
  });
}

export function renderApprovalCard(input: ApprovalCardInput): RenderedApprovalCard {
  const hash = payloadHash(input.payload);
  const redacted = redactPayloadForDisplay(input.payload);
  const warnings: string[] = [];
  if (redacted.redactedFields.length > 0) {
    warnings.push(`payload_contained_secret_like_field:${redacted.redactedFields.join(',')}`);
  }
  if (redacted.truncated) warnings.push('payload_preview_truncated');

  const header = [
    'APPROVAL REQUIRED',
    `Task: ${input.task_id}`,
    `Action: ${input.action}`,
    `Risk: ${input.risk}`,
    `Requested by: ${input.requested_by}`,
    '',
    `Exactly this: ${stripControlCharacters(input.description)}`,
    '',
    `Payload sha256: ${hash}`,
    `Expires: ${formatIst(input.expires_at)}`,
  ];
  const body =
    redacted.display.length === 0
      ? ['', 'Payload: (empty)']
      : ['', 'Payload:', ...redacted.display.map((row) => `- ${row.key}: ${row.value}`)];

  const plain = [...header, ...body].join('\n');
  const text = escapeMarkdownV2(plain);

  return Object.freeze({
    text,
    parse_mode: 'MarkdownV2',
    reply_markup: buildApprovalKeyboard(input.tokens),
    payload_hash: hash,
    warnings: Object.freeze(warnings),
  });
}

// ---------------------------------------------------------------------------
// Callback verification
// ---------------------------------------------------------------------------

export interface ApprovalLookup {
  /** Constant-time-safe lookup by sha256 hex of the presented token. */
  readonly findByTokenHash: (tokenHash: string) => ApprovalRecord | undefined;
}

export interface VerifyCallbackInput {
  readonly callbackData: unknown;
  readonly actorUserId: string;
  readonly allowlist: readonly string[];
  readonly store: ApprovalLookup;
  readonly now: Date;
  /**
   * Hash of the payload as it stands NOW. When supplied it must equal the hash
   * bound at request time, otherwise the approval is refused.
   */
  readonly currentPayloadHash?: string;
}

export type CallbackVerification =
  | {
      readonly ok: true;
      readonly decision: ApprovalDecision;
      readonly record: ApprovalRecord;
    }
  | { readonly ok: false; readonly reason: ApprovalFailureReason };

/**
 * Verifies an inline-keyboard callback. Rejects tampered, unknown, expired,
 * re-used, payload-mismatched, unauthorized, and self-approval callbacks.
 */
export function verifyCallback(input: VerifyCallbackInput): CallbackVerification {
  const parsed = parseCallbackData(input.callbackData);
  if (!parsed.ok) return { ok: false, reason: 'token_mismatch' };

  if (!isAuthorized(input.actorUserId, input.allowlist)) {
    return { ok: false, reason: 'unauthorized_user' };
  }

  const record = input.store.findByTokenHash(hashToken(parsed.token));
  if (record === undefined) return { ok: false, reason: 'not_found' };

  const expected = Buffer.from(record.token_hash, 'utf8');
  const presented = Buffer.from(hashToken(parsed.token), 'utf8');
  if (expected.length !== presented.length || !timingSafeEqual(expected, presented)) {
    return { ok: false, reason: 'token_mismatch' };
  }

  if (record.state !== 'pending') {
    return { ok: false, reason: record.state === 'expired' ? 'expired' : 'already_decided' };
  }

  const expiresAt = new Date(record.expires_at).getTime();
  if (!Number.isFinite(expiresAt) || input.now.getTime() > expiresAt) {
    return { ok: false, reason: 'expired' };
  }

  if (
    input.currentPayloadHash !== undefined &&
    input.currentPayloadHash !== record.payload_hash
  ) {
    return { ok: false, reason: 'payload_mismatch' };
  }

  if (input.actorUserId === record.requested_by) {
    return { ok: false, reason: 'self_approval' };
  }

  return { ok: true, decision: parsed.decision, record };
}
