/**
 * Approve / reject / cancel decisions, however they arrive.
 * Owner: Team E (E4). Zero dependencies, no HTTP.
 *
 * Two surfaces present decisions and both land here:
 *
 *   - the inline keyboard, where the token rides in `callback_data`;
 *   - a typed `/approve <task-id> <token>` or `/reject <task-id> <token> <reason>`,
 *     where the operator presents the same one-time token the HTTP decide route
 *     requires.
 *
 * WHERE THE TYPED TOKEN COMES FROM (blocker B-17): nowhere except the operator.
 * Core stores only `sha256(token)` and hands the raw token out exactly once, so
 * neither this package nor any lookup it has can reconstruct a token from a task
 * id. A typed command therefore either carries the token or it carries nothing —
 * and "nothing" is refused, never applied. There is deliberately no token-less
 * decision path here, for the same reason the task service refuses to expose one.
 *
 * Only TYPES are imported from ./dispatcher.ts, so there is no runtime import
 * cycle — type imports are erased.
 */

import type { ApprovalFailureReason, ApprovalRecord } from '../contracts/approval.ts';
import { UNAUTHORIZED_MESSAGE } from './auth.ts';
import type { ApprovalDecision } from './approval-token.ts';
import { verifyDecisionToken } from './approval-verify.ts';
import type { ControlKind, DispatchDeps, UpdateOutcome } from './dispatcher.ts';

/** Operator-facing text per failure reason. Never leaks internal detail. */
export const DECISION_FAILURE_MESSAGE: Readonly<Record<string, string>> = Object.freeze({
  not_found: 'This approval is no longer available.',
  expired: 'This approval has expired. Request a fresh one.',
  already_decided: 'This approval was already used.',
  token_mismatch: 'This button is not valid.',
  payload_mismatch: 'The request changed since approval was issued. Refused.',
  self_approval: 'The requester cannot approve their own request.',
  unauthorized_user: UNAUTHORIZED_MESSAGE,
});

/**
 * The typed path needs its own wording for a bad token: "this button is not
 * valid" is nonsense when no button was pressed. Covers a missing token and a
 * present-but-unusable one alike, because telling the two apart would describe
 * the shape of a valid token to whoever is guessing.
 */
export const TOKEN_REQUIRED_MESSAGE =
  'That command did not carry a usable one-time approval token, so no decision was applied. ' +
  'Use the Approve or Reject button on the approval card instead — the button carries the token.';

const TYPED_FAILURE_MESSAGE: Readonly<Record<string, string>> = Object.freeze({
  ...DECISION_FAILURE_MESSAGE,
  token_mismatch: TOKEN_REQUIRED_MESSAGE,
});

export const DECISION_TO_CONTROL: Readonly<Record<ApprovalDecision, ControlKind>> = Object.freeze({
  approve: 'approve',
  reject: 'reject',
  cancel: 'cancel',
});

const SHA256_HEX = /^[0-9a-f]{64}$/;

/**
 * Never throws. Anything that is not a well-formed sha256 hex — null, undefined,
 * a wrong-shaped string, or a rejected promise — becomes null, which the caller
 * treats as a mismatch.
 */
export async function resolveCurrentPayloadHash(
  deps: DispatchDeps,
  taskId: string,
): Promise<string | null> {
  try {
    const resolved = await deps.currentPayloadHash(taskId);
    if (typeof resolved !== 'string' || !SHA256_HEX.test(resolved)) return null;
    return resolved;
  } catch (error: unknown) {
    deps.log({
      level: 'error',
      event: 'payload_hash_lookup_failed',
      detail: error instanceof Error ? error.name : 'unknown',
    });
    return null;
  }
}

export interface AuthorizeDecisionInput {
  readonly decision: ApprovalDecision;
  /** The RAW one-time token. Never logged, never echoed back to the operator. */
  readonly token: string;
  readonly actorUserId: string;
  /**
   * The task the operator named, when they named one. A token that belongs to a
   * different task is refused: an approval is spent on the action it was issued
   * for or on nothing.
   */
  readonly expectedTaskId?: string;
}

export type DecisionAuthorization =
  | { readonly ok: true; readonly record: ApprovalRecord }
  | { readonly ok: false; readonly reason: ApprovalFailureReason };

/**
 * Full authorization for one decision. Two passes, deliberately:
 *
 *  1. identity, freshness, re-use and the no-self-approval rule, so those reasons
 *     are reported accurately before any payload work happens;
 *  2. the payload binding, resolved against what the executor holds RIGHT NOW.
 *
 * FAIL CLOSED: a payload hash that cannot be determined refuses, never approves.
 */
export async function authorizeDecision(
  deps: DispatchDeps,
  input: AuthorizeDecisionInput,
): Promise<DecisionAuthorization> {
  const base = {
    decision: input.decision,
    token: input.token,
    actorUserId: input.actorUserId,
    allowlist: deps.allowlist,
    store: deps.approvals,
  };

  const identity = await verifyDecisionToken({ ...base, now: deps.now() });
  if (!identity.ok) return { ok: false, reason: identity.reason };

  if (input.expectedTaskId !== undefined && input.expectedTaskId !== identity.record.task_id) {
    // The token is real but belongs to another task. Say `token_mismatch` rather
    // than naming the task it does belong to.
    return { ok: false, reason: 'token_mismatch' };
  }

  const currentHash = await resolveCurrentPayloadHash(deps, identity.record.task_id);
  if (currentHash === null) {
    deps.log({ level: 'error', event: 'payload_hash_unavailable', detail: identity.record.task_id });
    return { ok: false, reason: 'payload_mismatch' };
  }

  const verdict = await verifyDecisionToken({ ...base, now: deps.now(), currentPayloadHash: currentHash });
  if (!verdict.ok) return { ok: false, reason: verdict.reason };
  return { ok: true, record: verdict.record };
}

export interface TypedDecisionInput {
  readonly decision: 'approve' | 'reject';
  readonly operator: string;
  readonly taskId: string;
  /** null when the operator typed no token, or an unusable one. */
  readonly token: string | null;
  readonly reason?: string;
}

export interface TypedDecisionResult {
  readonly outcome: UpdateOutcome;
  /** What to send back. The caller owns the transport. */
  readonly message: string;
}

/**
 * Applies a typed `/approve` or `/reject`. Returns the operator-facing message
 * rather than sending it, so this module needs nothing from the dispatcher at
 * runtime.
 */
export async function handleTypedDecision(
  deps: DispatchDeps,
  input: TypedDecisionInput,
): Promise<TypedDecisionResult> {
  const refuse = (reason: ApprovalFailureReason): TypedDecisionResult => {
    deps.log({ level: 'warn', event: 'typed_decision_refused', detail: reason });
    return {
      outcome: { kind: 'refused', reason },
      message: TYPED_FAILURE_MESSAGE[reason] ?? TOKEN_REQUIRED_MESSAGE,
    };
  };

  if (input.token === null) return refuse('token_mismatch');

  const authorized = await authorizeDecision(deps, {
    decision: input.decision,
    token: input.token,
    actorUserId: input.operator,
    expectedTaskId: input.taskId,
  });
  if (!authorized.ok) return refuse(authorized.reason);

  const message = await deps.tasks.control({
    kind: input.decision,
    operator: input.operator,
    taskId: authorized.record.task_id,
    approval: { approvalId: authorized.record.id, token: input.token },
    viaCallback: false,
    ...(input.reason === undefined ? {} : { reason: input.reason }),
  });
  return { outcome: { kind: 'controlled', control: input.decision }, message };
}
