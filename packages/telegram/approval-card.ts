/**
 * Telegram approval card rendering, canonical payload hashing, and the package's
 * approval entry point (tokens and verification are re-exported from their own
 * modules below).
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

import { APPROVAL_TTL_SECONDS } from '../contracts/approval.ts';
import type { ApprovalAction } from '../contracts/approval.ts';
import type { RiskLevel } from '../contracts/task.ts';
import { escapeMarkdownV2, redactSecrets, stripControlCharacters } from './formatter.ts';
import type { ApprovalDecision } from './approval-token.ts';
import { buildCallbackData, sha256Hex } from './approval-token.ts';

/**
 * Tokens, callback-data encoding and decision verification live in their own
 * modules — a card is a rendering concern and verification is a security
 * concern. They are re-exported here because this module has always been the
 * package's approval entry point and other packages import it by that name.
 */
export {
  APPROVAL_DECISIONS,
  CALLBACK_SEPARATOR,
  CALLBACK_VERSION,
  TELEGRAM_CALLBACK_DATA_MAX_BYTES,
  TOKEN_TEXT_LENGTH,
  buildCallbackData,
  generateApprovalToken,
  hashToken,
  parseCallbackData,
  sha256Hex,
} from './approval-token.ts';
export type { ApprovalDecision, CallbackParse } from './approval-token.ts';
export { verifyCallback, verifyDecisionToken } from './approval-verify.ts';
export type {
  ApprovalLookup,
  CallbackVerification,
  VerifyCallbackInput,
  VerifyDecisionInput,
} from './approval-verify.ts';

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

/** Full, untruncated sha256 hex of the canonical payload. */
export function payloadHash(payload: unknown): string {
  return sha256Hex(canonicalJson(payload));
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
