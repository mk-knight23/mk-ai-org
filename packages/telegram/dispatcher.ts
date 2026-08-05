/**
 * Update dispatch: allowlist -> de-duplication -> parse -> route -> task service.
 * Owner: Team E (E1 + E4 + E5). Zero dependencies. No HTTP here.
 *
 * Every inbound field is treated as untrusted and narrowed explicitly.
 */

import type { RouteDecision } from './router.ts';
import { route } from './router.ts';
import { COMMAND_SPECS, renderHelp } from './command-parser.ts';
import { UNAUTHORIZED_MESSAGE, isAuthorized } from './auth.ts';
import type { BoundedSeenSet, RefusalGate } from './auth.ts';
import { prepareOutbound } from './formatter.ts';
import type { TelegramTransport } from './transport.ts';
import type { ApprovalLookup } from './approval-card.ts';
import { asChatId, asId, asRecord, asText } from './update-narrow.ts';
import { handleCallback } from './callback-handler.ts';
import { handleTypedDecision } from './decision-handler.ts';
import type { LimitedRateClass, RateLimiter } from './rate-limit.ts';
import { classifyRateClass, rateLimitedMessage } from './rate-policy.ts';

export const REPORT_KINDS = [
  'status',
  'agents',
  'tasks',
  'task',
  'cost',
  'health',
  'backups',
  'updates',
] as const;
export type ReportKind = (typeof REPORT_KINDS)[number];

export const CONTROL_KINDS = ['approve', 'reject', 'cancel', 'emergency-stop', 'resume'] as const;
export type ControlKind = (typeof CONTROL_KINDS)[number];

export interface TaskSubmission {
  readonly operator: string;
  readonly goal: string;
  readonly decision: RouteDecision;
  /** Stable per Telegram update. Replaying it must be a no-op downstream. */
  readonly idempotency_key: string;
  readonly source: 'telegram';
}

export interface TaskAck {
  readonly task_id: string;
  readonly message: string;
}

export interface ReportRequest {
  readonly kind: ReportKind;
  readonly operator: string;
  readonly taskId?: string;
}

/**
 * Proof that a decision may be applied: the approval it belongs to and the raw
 * one-time token, which is exactly what `POST /approvals/:id/decide` requires.
 *
 * The token is the secret. It is never stored by this package, never logged, and
 * never echoed back to the operator.
 */
export interface ApprovalEvidence {
  /** The `:id` of the approval. Resolved from the token, never from operator text. */
  readonly approvalId: string;
  /** Raw one-time token, base64url per D-0008. Validated with core's helper. */
  readonly token: string;
}

interface ControlRequestBase {
  readonly operator: string;
  readonly taskId?: string;
  readonly reason?: string;
  /** Present when the decision arrived through an inline keyboard button. */
  readonly viaCallback?: boolean;
}

/**
 * An approve or reject. `approval` is REQUIRED, not optional: an optional token
 * invites a caller to omit it and forces something downstream to decide what a
 * missing one means, which is precisely the token-less decision path the task
 * service refuses to expose (blocker B-17). Making it required means a decision
 * without evidence cannot be constructed at all.
 */
export interface ApprovalControlRequest extends ControlRequestBase {
  readonly kind: 'approve' | 'reject';
  /** Always known for a decision: it comes from the verified approval record. */
  readonly taskId: string;
  readonly approval: ApprovalEvidence;
}

/** Controls that are not approval decisions and spend no token. */
export interface OperationalControlRequest extends ControlRequestBase {
  readonly kind: 'cancel' | 'emergency-stop' | 'resume';
}

export type ControlRequest = ApprovalControlRequest | OperationalControlRequest;

/**
 * Implemented by the core task service (not by Team E). The dispatcher awaits
 * these calls, so implementations MUST enqueue rather than execute.
 */
export interface TaskService {
  readonly submit: (input: TaskSubmission) => Promise<TaskAck>;
  readonly report: (input: ReportRequest) => Promise<string>;
  readonly control: (input: ControlRequest) => Promise<string>;
}

export interface LogEntry {
  readonly level: 'info' | 'warn' | 'error';
  readonly event: string;
  readonly detail?: string;
}

export interface DispatchDeps {
  readonly allowlist: readonly string[];
  readonly transport: TelegramTransport;
  readonly tasks: TaskService;
  readonly approvals: ApprovalLookup;
  /**
   * Returns the sha256 hex of the payload the EXECUTOR currently holds for a
   * task, or null when it cannot be determined.
   *
   * This closes the payload-swap hole: an approval issued for one payload must
   * not be usable for another. It is REQUIRED — not optional — so that no caller
   * can silently skip the binding check. Null (or a malformed value, or a thrown
   * error) is treated as a MISMATCH: the approval is refused, never granted.
   */
  readonly currentPayloadHash: (taskId: string) => Promise<string | null> | string | null;
  readonly seen: BoundedSeenSet;
  readonly refusalGate: RefusalGate;
  /**
   * Per-sender inbound rate limit, applied in front of dispatch.
   *
   * REQUIRED, not optional, for the same reason `currentPayloadHash` is: an
   * optional limiter is a limiter every future call site is free to forget, and
   * the failure mode of forgetting is silent. `infra/dns-edge.md` calls
   * origin-side limiting "not optional" — so it is not optional in the type
   * either.
   *
   * It is consulted only AFTER the allowlist check. See `handleUpdate`.
   */
  readonly rateLimiter: RateLimiter;
  readonly now: () => Date;
  readonly log: (entry: LogEntry) => void;
  readonly botUsername?: string;
}

export type UpdateOutcome =
  | { readonly kind: 'ignored'; readonly reason: 'duplicate' | 'unsupported' | 'no_text' }
  | { readonly kind: 'unauthorized'; readonly notified: boolean }
  | { readonly kind: 'refused'; readonly reason: string }
  | { readonly kind: 'parse_error'; readonly code: string }
  | { readonly kind: 'submitted'; readonly task_id: string }
  | { readonly kind: 'reported'; readonly report: ReportKind | 'help' | 'start' }
  | { readonly kind: 'controlled'; readonly control: ControlKind }
  | {
      readonly kind: 'rate_limited';
      readonly rateClass: LimitedRateClass;
      /** False means the refusal was silent because the notice budget was spent. */
      readonly notified: boolean;
    }
  | { readonly kind: 'clarify' };

const START_MESSAGE = 'Ready. Send /help for the command list.';
const CLARIFY_MESSAGE =
  'I could not determine a clear intent. Use an explicit command; /help lists them.';
const ADMIN_TEXT_MESSAGE =
  'Administrative actions require an explicit command, not free text. See /help.';

async function reply(deps: DispatchDeps, chatId: string, text: string): Promise<void> {
  for (const chunk of prepareOutbound(text)) {
    const result = await deps.transport.sendMessage({
      chat_id: chatId,
      text: chunk,
      parse_mode: 'MarkdownV2',
    });
    if (!result.ok) {
      deps.log({ level: 'error', event: 'send_message_failed', detail: result.error });
    }
  }
}

const SIMPLE_TO_REPORT: Readonly<Record<string, ReportKind>> = Object.freeze({
  status: 'status',
  agents: 'agents',
  tasks: 'tasks',
  cost: 'cost',
  health: 'health',
  backups: 'backups',
  updates: 'updates',
});

async function handleMessage(
  deps: DispatchDeps,
  operator: string,
  chatId: string,
  text: string,
  updateId: string,
): Promise<UpdateOutcome> {
  if (!deps.seen.record(`update:${updateId}`)) {
    deps.log({ level: 'info', event: 'duplicate_update', detail: updateId });
    return { kind: 'ignored', reason: 'duplicate' };
  }

  const routed = route(text, deps.botUsername);
  const decision = routed.decision;

  // Rate limiting runs BEFORE anything that produces output or reaches the task
  // service, including the prohibited-content refusal, so no branch below can be
  // used as an unmetered outbound path. Routing itself is pure and table-driven,
  // which is why it is safe to run first: it is needed to know which budget the
  // message spends, and it costs nothing but CPU.
  //
  // De-duplication runs before this on purpose. A Telegram retry of a message we
  // already handled must not spend a second request from the operator's budget.
  const rate = deps.rateLimiter.check(operator, classifyRateClass(routed.parse));
  if (!rate.allowed) {
    deps.log({
      level: 'warn',
      event: 'rate_limited',
      detail: `${rate.rateClass}:${rate.notify ? 'notified' : 'silent'}`,
    });
    if (rate.notify) await reply(deps, chatId, rateLimitedMessage(rate.retryAfterSeconds));
    return { kind: 'rate_limited', rateClass: rate.rateClass, notified: rate.notify };
  }

  if (decision.refusal !== null) {
    deps.log({ level: 'warn', event: 'request_refused', detail: decision.flags.join(',') });
    await reply(deps, chatId, decision.refusal);
    return { kind: 'refused', reason: decision.flags.join(',') };
  }

  if (!routed.parse.ok && routed.parse.code !== 'not_a_command') {
    await reply(deps, chatId, routed.parse.message);
    return { kind: 'parse_error', code: routed.parse.code };
  }

  if (decision.override_claims_ignored.length > 0) {
    deps.log({
      level: 'warn',
      event: 'override_claim_ignored',
      detail: decision.override_claims_ignored.join(','),
    });
  }

  const parsed = routed.parse;

  if (parsed.ok && parsed.kind === 'simple') {
    if (parsed.command === 'help') {
      await reply(deps, chatId, renderHelp());
      return { kind: 'reported', report: 'help' };
    }
    if (parsed.command === 'start') {
      await reply(deps, chatId, START_MESSAGE);
      return { kind: 'reported', report: 'start' };
    }
    if (parsed.command === 'emergency-stop' || parsed.command === 'resume') {
      const message = await deps.tasks.control({ kind: parsed.command, operator });
      await reply(deps, chatId, message);
      return { kind: 'controlled', control: parsed.command };
    }
    const kind = SIMPLE_TO_REPORT[parsed.command];
    if (kind === undefined) {
      await reply(deps, chatId, CLARIFY_MESSAGE);
      return { kind: 'clarify' };
    }
    const message = await deps.tasks.report({ kind, operator });
    await reply(deps, chatId, message);
    return { kind: 'reported', report: kind };
  }

  if (parsed.ok && parsed.kind === 'id') {
    if (parsed.command === 'task') {
      const message = await deps.tasks.report({ kind: 'task', operator, taskId: parsed.taskId });
      await reply(deps, chatId, message);
      return { kind: 'reported', report: 'task' };
    }
    if (parsed.command === 'approve') {
      const result = await handleTypedDecision(deps, {
        decision: 'approve',
        operator,
        taskId: parsed.taskId,
        token: parsed.token,
      });
      await reply(deps, chatId, result.message);
      return result.outcome;
    }
    const message = await deps.tasks.control({
      kind: 'cancel',
      operator,
      taskId: parsed.taskId,
    });
    await reply(deps, chatId, message);
    return { kind: 'controlled', control: 'cancel' };
  }

  if (parsed.ok && parsed.kind === 'reject') {
    const result = await handleTypedDecision(deps, {
      decision: 'reject',
      operator,
      taskId: parsed.taskId,
      token: parsed.token,
      reason: parsed.reason,
    });
    await reply(deps, chatId, result.message);
    return result.outcome;
  }

  const goal = parsed.ok && parsed.kind === 'goal' ? parsed.goal : text;

  if (decision.worker === 'none') {
    if (decision.intent === 'status') {
      const message = await deps.tasks.report({ kind: 'status', operator });
      await reply(deps, chatId, message);
      return { kind: 'reported', report: 'status' };
    }
    await reply(deps, chatId, decision.intent === 'admin' ? ADMIN_TEXT_MESSAGE : CLARIFY_MESSAGE);
    return { kind: 'clarify' };
  }

  const ack = await deps.tasks.submit({
    operator,
    goal,
    decision,
    idempotency_key: `telegram:update:${updateId}`,
    source: 'telegram',
  });
  await reply(deps, chatId, ack.message);
  return { kind: 'submitted', task_id: ack.task_id };
}

/**
 * Handles exactly one Telegram update. Never throws for malformed input; the
 * HTTP layer converts anything unexpected into a recorded internal error.
 */
export async function handleUpdate(update: unknown, deps: DispatchDeps): Promise<UpdateOutcome> {
  const root = asRecord(update);
  if (root === null) return { kind: 'ignored', reason: 'unsupported' };

  const callbackQuery = asRecord(root.callback_query);
  if (callbackQuery !== null) return handleCallback(deps, callbackQuery);

  const updateId = asId(root.update_id);
  if (updateId === null) return { kind: 'ignored', reason: 'unsupported' };

  const message = asRecord(root.message) ?? asRecord(root.edited_message);
  if (message === null) return { kind: 'ignored', reason: 'unsupported' };

  const from = asRecord(message.from);
  const chat = asRecord(message.chat);
  const operator = from === null ? null : asId(from.id);
  const chatId = chat === null ? null : asChatId(chat.id);
  if (chatId === null) return { kind: 'ignored', reason: 'unsupported' };

  // ORDERING IS LOAD-BEARING: the allowlist decides before the rate limiter is
  // ever consulted, and the unauthorized branch below contains no rate-limit
  // code at all. That is what makes a throttled unknown sender indistinguishable
  // from an untouched one, and what keeps attacker-supplied ids out of the
  // limiter's bounded map. Both arguments in full: see AUTH BEFORE LIMIT in
  // ./rate-policy.ts. Unauthorized traffic is still bounded outbound by
  // `refusalGate`, which answers each chat at most once.
  if (operator === null || !isAuthorized(operator, deps.allowlist)) {
    deps.log({ level: 'warn', event: 'unauthorized_sender' });
    const notify = deps.refusalGate.shouldNotify(chatId);
    if (notify) await reply(deps, chatId, UNAUTHORIZED_MESSAGE);
    return { kind: 'unauthorized', notified: notify };
  }

  const text = asText(message.text) ?? asText(message.caption);
  if (text === null) {
    if (!deps.seen.record(`update:${updateId}`)) return { kind: 'ignored', reason: 'duplicate' };
    return { kind: 'ignored', reason: 'no_text' };
  }

  return handleMessage(deps, operator, chatId, text, updateId);
}

/** Command surface exposed to operators. Re-exported for the status report. */
export const SUPPORTED_COMMAND_COUNT = COMMAND_SPECS.length;
