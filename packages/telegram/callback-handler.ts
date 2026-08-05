/**
 * Inline-keyboard callback handling.
 * Owner: Team E (E4). Zero dependencies, no HTTP.
 *
 * Decoding the button lives here; deciding whether the approval may be spent
 * lives in ./decision-handler.ts, which the typed `/approve` and `/reject`
 * commands use too. One verification body, two surfaces — J-05 was a binding
 * check that existed but was not on the wired path, and two bodies is how that
 * comes back.
 *
 * Only TYPES are imported from ./dispatcher.ts, so there is no runtime import
 * cycle — type imports are erased.
 */

import { UNAUTHORIZED_MESSAGE, isAuthorized } from './auth.ts';
import { parseCallbackData } from './approval-token.ts';
import {
  DECISION_FAILURE_MESSAGE,
  DECISION_TO_CONTROL,
  authorizeDecision,
} from './decision-handler.ts';
import { asId, asRecord, asText } from './update-narrow.ts';
import { RATE_LIMIT_CALLBACK_MESSAGE } from './rate-policy.ts';
import type { DispatchDeps, UpdateOutcome } from './dispatcher.ts';

/** Operator-facing text per failure reason. Never leaks internal detail. */
export const CALLBACK_FAILURE_MESSAGE = DECISION_FAILURE_MESSAGE;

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

  // A button press spends the `standard` budget: it reaches the approval store
  // and the task service, so it is not read-only. It is checked before the
  // callback data is parsed, so a flood of forged buttons is refused without
  // touching the approval store at all.
  //
  // When the notice budget is spent we answer nothing. Telegram then shows the
  // button spinning until it times out, which is a worse experience than a toast
  // and a deliberate trade: answering every refused press is exactly the 1:1
  // outbound amplification the notice budget exists to prevent.
  const rate = deps.rateLimiter.check(operator, 'standard');
  if (!rate.allowed) {
    deps.log({
      level: 'warn',
      event: 'rate_limited',
      detail: `callback:${rate.notify ? 'notified' : 'silent'}`,
    });
    if (rate.notify) {
      await deps.transport.answerCallbackQuery({
        callback_query_id: queryId,
        text: RATE_LIMIT_CALLBACK_MESSAGE,
        show_alert: true,
      });
    }
    return { kind: 'rate_limited', rateClass: rate.rateClass, notified: rate.notify };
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

  // A tampered button is refused before the approval store is touched, so it
  // cannot be used to probe which tokens exist.
  const parsed = parseCallbackData(query.data);
  if (!parsed.ok) return refuse('token_mismatch');

  const authorized = await authorizeDecision(deps, {
    decision: parsed.decision,
    token: parsed.token,
    actorUserId: operator,
  });
  if (!authorized.ok) return refuse(authorized.reason);

  const record = authorized.record;
  const control = DECISION_TO_CONTROL[parsed.decision];

  // `cancel` is not an approval decision: the task service cancels by task id and
  // spends no token, so no approval evidence is attached to it.
  const message =
    parsed.decision === 'cancel'
      ? await deps.tasks.control({
          kind: 'cancel',
          operator,
          taskId: record.task_id,
          viaCallback: true,
        })
      : await deps.tasks.control({
          kind: parsed.decision,
          operator,
          taskId: record.task_id,
          approval: { approvalId: record.id, token: parsed.token },
          viaCallback: true,
        });

  await deps.transport.answerCallbackQuery({ callback_query_id: queryId, text: message });
  return { kind: 'controlled', control };
}
