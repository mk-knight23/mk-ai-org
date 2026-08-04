/**
 * Inline-keyboard callback handling: one-time token verification plus the
 * payload-swap binding check.
 * Owner: Team E (E4). Zero dependencies, no HTTP.
 *
 * Only TYPES are imported from ./dispatcher.ts, so there is no runtime import
 * cycle — type imports are erased.
 */

import { UNAUTHORIZED_MESSAGE, isAuthorized } from './auth.ts';
import { verifyCallback } from './approval-card.ts';
import type { ApprovalDecision } from './approval-card.ts';
import { asId, asRecord, asText } from './update-narrow.ts';
import type { ControlKind, DispatchDeps, UpdateOutcome } from './dispatcher.ts';

/** Operator-facing text per failure reason. Never leaks internal detail. */
export const CALLBACK_FAILURE_MESSAGE: Readonly<Record<string, string>> = Object.freeze({
  not_found: 'This approval is no longer available.',
  expired: 'This approval has expired. Request a fresh one.',
  already_decided: 'This approval was already used.',
  token_mismatch: 'This button is not valid.',
  payload_mismatch: 'The request changed since approval was issued. Refused.',
  self_approval: 'The requester cannot approve their own request.',
  unauthorized_user: UNAUTHORIZED_MESSAGE,
});

const CALLBACK_TO_CONTROL: Readonly<Record<ApprovalDecision, ControlKind>> = Object.freeze({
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
async function resolveCurrentPayloadHash(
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

export async function handleCallback(
  deps: DispatchDeps,
  query: Readonly<Record<string, unknown>>,
): Promise<UpdateOutcome> {
  const from = asRecord(query.from);
  const operator = from === null ? null : asId(from.id);
  const queryId = asText(query.id);
  if (queryId === null) return { kind: 'ignored', reason: 'unsupported' };

  if (operator === null || !isAuthorized(operator, deps.allowlist)) {
    deps.log({ level: 'warn', event: 'unauthorized_callback' });
    await deps.transport.answerCallbackQuery({
      callback_query_id: queryId,
      text: UNAUTHORIZED_MESSAGE,
      show_alert: true,
    });
    return { kind: 'unauthorized', notified: true };
  }

  if (!deps.seen.record(`callback:${queryId}`)) {
    return { kind: 'ignored', reason: 'duplicate' };
  }

  const refuse = async (reason: string): Promise<UpdateOutcome> => {
    deps.log({ level: 'warn', event: 'callback_rejected', detail: reason });
    await deps.transport.answerCallbackQuery({
      callback_query_id: queryId,
      text: CALLBACK_FAILURE_MESSAGE[reason] ?? 'Refused.',
      show_alert: true,
    });
    return { kind: 'refused', reason };
  };

  // Pass 1 — identity, freshness, authorization, and the no-self-approval rule.
  // Run first so those reasons are reported accurately, before any payload work.
  const identity = verifyCallback({
    callbackData: query.data,
    actorUserId: operator,
    allowlist: deps.allowlist,
    store: deps.approvals,
    now: deps.now(),
  });
  if (!identity.ok) return refuse(identity.reason);

  // Pass 2 — bind the decision to the payload the executor holds RIGHT NOW, so an
  // approval for one payload cannot be spent on another. FAIL CLOSED: a hash we
  // cannot determine is refused, never approved.
  const currentHash = await resolveCurrentPayloadHash(deps, identity.record.task_id);
  if (currentHash === null) {
    deps.log({
      level: 'error',
      event: 'payload_hash_unavailable',
      detail: identity.record.task_id,
    });
    return refuse('payload_mismatch');
  }

  const verdict = verifyCallback({
    callbackData: query.data,
    actorUserId: operator,
    allowlist: deps.allowlist,
    store: deps.approvals,
    now: deps.now(),
    currentPayloadHash: currentHash,
  });
  if (!verdict.ok) return refuse(verdict.reason);

  const control = CALLBACK_TO_CONTROL[verdict.decision];
  const message = await deps.tasks.control({
    kind: control,
    operator,
    taskId: verdict.record.task_id,
    viaCallback: true,
  });
  await deps.transport.answerCallbackQuery({ callback_query_id: queryId, text: message });
  return { kind: 'controlled', control };
}
