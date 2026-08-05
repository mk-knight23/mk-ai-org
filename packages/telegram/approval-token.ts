/**
 * One-time approval tokens and the Telegram `callback_data` encoding.
 * Owner: Team E (E4). Zero dependencies beyond node:crypto.
 *
 * TOKEN SHAPE IS NOT DEFINED HERE. Core mints the token and therefore owns its
 * encoding (decision D-0008: base64url, not hex, because a hex token could not
 * fit Telegram's 64-byte `callback_data`). This module imports
 * `isWellFormedApprovalToken` and `APPROVAL_TOKEN_CHARS` from core rather than
 * restating the rule as a local regex, so a future encoding change cannot leave
 * this layer validating the previous shape — which is exactly how a check starts
 * passing for the wrong reason.
 *
 * `TELEGRAM_CALLBACK_DATA_MAX_BYTES` is the one constant that IS owned here: it
 * is a property of the Telegram Bot API, not of the token. Core mirrors it to
 * size its budget.
 */

import { createHash, randomBytes } from 'node:crypto';
import { TOKEN_BYTES } from '../contracts/approval.ts';
import { APPROVAL_TOKEN_CHARS, isWellFormedApprovalToken } from '../core/approval-service.ts';

export const APPROVAL_DECISIONS = ['approve', 'reject', 'cancel'] as const;
export type ApprovalDecision = (typeof APPROVAL_DECISIONS)[number];

export const CALLBACK_VERSION = '1';
export const CALLBACK_SEPARATOR = '|';
/** Telegram limit for callback_data. Owned by this layer; core mirrors it. */
export const TELEGRAM_CALLBACK_DATA_MAX_BYTES = 64;
/**
 * Characters in a raw token, taken from core's derivation rather than counted
 * here. Re-exported under the name this package has always used.
 */
export const TOKEN_TEXT_LENGTH = APPROVAL_TOKEN_CHARS;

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

export function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

/**
 * Mints a token in core's encoding. Used by tests and by any caller that issues
 * a card without going through the database; core's `mintApprovalToken` is the
 * production minter and produces a byte-identical shape.
 */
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
  // Length AND alphabet, both from core's definition of a token.
  if (!isWellFormedApprovalToken(token)) return { ok: false, reason: 'malformed' };
  return { ok: true, decision, token };
}
