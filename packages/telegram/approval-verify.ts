/**
 * The single decision point for "may this approval be spent?".
 * Owner: Team E (E4). Zero dependencies beyond node:crypto.
 *
 * Two callers present a decision, and they must be judged identically:
 *
 *   - an inline-keyboard button, whose token arrives inside `callback_data`;
 *   - a typed `/approve` or `/reject` command, whose token the operator presents
 *     directly, exactly as `POST /approvals/:id/decide` requires it.
 *
 * `verifyCallback` is therefore a thin decoder in front of `verifyDecisionToken`.
 * Keeping one body rather than two is deliberate: J-05 was a payload-binding
 * check that existed but was not on the wired path, and two verification bodies
 * is how that happens again.
 *
 * Every refusal reason comes from the frozen `ApprovalFailureReason` list. No new
 * reason string is invented here.
 */

import { timingSafeEqual } from 'node:crypto';
import type { ApprovalFailureReason, ApprovalRecord } from '../contracts/approval.ts';
import { isWellFormedApprovalToken } from '../core/approval-service.ts';
import type { ApprovalDecision } from './approval-token.ts';
import { hashToken, parseCallbackData } from './approval-token.ts';
import { isAuthorized } from './auth.ts';

export interface ApprovalLookup {
  /**
   * Constant-time-safe lookup by sha256 hex of the presented token.
   *
   * ASYNC BY NECESSITY, not by style. This was the last synchronous interface in the approval
   * path, and while it stayed synchronous its only implementation had to take the synchronous
   * `SqlClient` — which cannot be implemented against PostgreSQL. The practical consequence was
   * that on the production database, inline-keyboard approval had no working lookup: the single
   * control standing in front of every consequential action was the one part that would not run.
   * See blocker B-10.
   */
  readonly findByTokenHash: (tokenHash: string) => Promise<ApprovalRecord | undefined>;
}

export interface VerifyDecisionInput {
  readonly decision: ApprovalDecision;
  /** The RAW one-time token as presented. Never logged, never echoed. */
  readonly token: string;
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

export interface VerifyCallbackInput {
  readonly callbackData: unknown;
  readonly actorUserId: string;
  readonly allowlist: readonly string[];
  readonly store: ApprovalLookup;
  readonly now: Date;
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
 * Verifies a presented token against the approval it claims. Rejects malformed,
 * unknown, expired, re-used, payload-mismatched, unauthorized and self-approval
 * decisions, whichever surface they arrived on.
 *
 * Check order, stated to match what the code actually does: token SHAPE first, then actor
 * identity, then the store lookup and the constant-time hash comparison. A malformed token is
 * refused before it can probe the store at all, and a non-allowlisted actor is refused whatever
 * token they present — so neither branch leaks which tokens exist. (An earlier version of this
 * comment claimed cryptography ran before identity, which the code below has never done. The
 * ordering is sound; the comment was not.)
 */
export async function verifyDecisionToken(input: VerifyDecisionInput): Promise<CallbackVerification> {
  // Shape, by core's definition. A malformed token is refused before it can be
  // used to probe the store at all.
  if (!isWellFormedApprovalToken(input.token)) return { ok: false, reason: 'token_mismatch' };

  if (!isAuthorized(input.actorUserId, input.allowlist)) {
    return { ok: false, reason: 'unauthorized_user' };
  }

  const record = await input.store.findByTokenHash(hashToken(input.token));
  if (record === undefined) return { ok: false, reason: 'not_found' };

  const expected = Buffer.from(record.token_hash, 'utf8');
  const presented = Buffer.from(hashToken(input.token), 'utf8');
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

  if (input.currentPayloadHash !== undefined && input.currentPayloadHash !== record.payload_hash) {
    return { ok: false, reason: 'payload_mismatch' };
  }

  if (input.actorUserId === record.requested_by) {
    return { ok: false, reason: 'self_approval' };
  }

  return { ok: true, decision: input.decision, record };
}

/**
 * Verifies an inline-keyboard callback. Unparseable callback data is refused as
 * `token_mismatch` before the store is touched, so a tampered button cannot be
 * used to probe which tokens exist.
 */
export async function verifyCallback(input: VerifyCallbackInput): Promise<CallbackVerification> {
  const parsed = parseCallbackData(input.callbackData);
  if (!parsed.ok) return { ok: false, reason: 'token_mismatch' };

  return verifyDecisionToken({
    decision: parsed.decision,
    token: parsed.token,
    actorUserId: input.actorUserId,
    allowlist: input.allowlist,
    store: input.store,
    now: input.now,
    ...(input.currentPayloadHash === undefined
      ? {}
      : { currentPayloadHash: input.currentPayloadHash }),
  });
}
