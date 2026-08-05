/**
 * Which budget an inbound update spends, and what the operator is told when it
 * has none left. Owner: Team E (E5 + E6). Zero dependencies. Pure functions only.
 *
 * The mechanism lives in ./rate-limit.ts. This file is the POLICY, kept separate
 * so the two judgement calls below are reviewable on their own and so neither
 * file needs to grow past the size limit.
 *
 * ---------------------------------------------------------------------------
 * JUDGEMENT CALL 1 — what happens to an allowlisted operator who is over budget
 * ---------------------------------------------------------------------------
 * Options considered:
 *
 *  (a) Silent drop. REJECTED. The operator learns nothing and reasonably assumes
 *      the bot is down, so the human response is to send the message again —
 *      which is the exact behaviour the limit is trying to damp. Worse, Telegram
 *      itself retries a webhook that does not return 200, so a silent drop
 *      combined with a non-200 turns one message into a retry storm. (This
 *      package already always answers 200, so that half is handled; the operator
 *      half is not.)
 *
 *  (b) Reply "slow down" to every refused message. REJECTED. That makes the
 *      limiter an amplifier: a thousand refused inbound messages become a
 *      thousand outbound Bot API calls, which is the traffic and the cost the
 *      limit exists to avoid. Telegram then rate-limits the BOT, which degrades
 *      the channel for everything including approvals.
 *
 *  (c) CHOSEN: reply once, then go quiet. The refusal is reported through a
 *      dedicated notice budget of one message per minute per sender
 *      (`DEFAULT_NOTICE_BUCKET`). A human who trips the limit is told exactly
 *      once, with a concrete retry time, and told that read-only commands and
 *      `/emergency-stop` still work. A flood is answered once and then costs
 *      nothing outbound. The outcome is still recorded on every refusal, so the
 *      silence is observable in the log even when it is invisible in the chat.
 *
 * ---------------------------------------------------------------------------
 * JUDGEMENT CALL 2 — read-only and emergency commands
 * ---------------------------------------------------------------------------
 * These do NOT share the task-creating budget. Three classes, deliberately:
 *
 *  `safety` — `/emergency-stop` only. NEVER refused, and structurally so: the
 *      refused arm of `RateDecision` cannot be constructed for this class. The
 *      precedent is already set across this build — read-only status stays
 *      answerable even when the system has hard-stopped itself, because an
 *      operator who has halted the system still needs to see it. The same logic
 *      applies with more force in the other direction: the operator who is
 *      hammering the bot hard enough to be throttled is precisely the operator
 *      most likely to be watching something go wrong, and a limiter that can
 *      swallow the stop command has converted a rate limit into an availability
 *      failure of the one control that matters. `/emergency-stop` also never
 *      allocates limiter state, so it cannot evict anyone else's buckets.
 *      ACCEPTED RESIDUAL RISK: `/emergency-stop` is therefore an unbounded 1:1
 *      outbound path for an allowlisted sender. That requires the operator's own
 *      Telegram account, at which point the attacker can do worse things than
 *      make the bot talk, and Telegram's own inbound limits still apply.
 *
 *  `readonly` — reports and local help. Their own, larger budget. Reading state
 *      creates no work in the org: no task row, no worker, no model call, no
 *      money. It is also what an operator does WHILE something is going wrong,
 *      so it is the last thing that should be rationed. It is still bounded,
 *      because each report is an outbound message and a task-service query.
 *
 *  `standard` — everything that changes something or spends something: the five
 *      goal commands, `/cancel`, `/resume`, approval decisions, inline button
 *      presses, parse failures and free text.
 *      Two notes on the edges. `/resume` is here, not in `readonly`, because it
 *      un-stops the org — that is a state change wearing a short name. Approval
 *      decisions are here rather than exempt because running out of budget
 *      mid-approval fails SAFE: the dangerous action stays un-approved and the
 *      approval expires on its own. Being unable to approve is an inconvenience;
 *      being unable to stop is an incident, which is why only the stop is exempt.
 */

/*
 * ---------------------------------------------------------------------------
 * AUTH BEFORE LIMIT — why `dispatcher.ts` checks the allowlist first
 * ---------------------------------------------------------------------------
 * The limiter is consulted only after the allowlist has admitted the sender, and
 * the unauthorized branch of `handleUpdate` contains no rate-limit code at all.
 * Two independent reasons, either of which alone would settle it:
 *
 *  1. ANTI-ORACLE. An unknown sender already receives exactly one fixed,
 *     information-free refusal and then silence. If a rate-limited unknown sender
 *     received anything else — a "slow down" notice, a different string, a reply
 *     where there had been silence, even a different outcome shape — then the
 *     difference between "you are throttled" and "you are not on the allowlist"
 *     would tell an attacker that their candidate id is RECOGNISED. Enumerating
 *     the operator id is the first step of every other attack on this channel, so
 *     the two responses must be indistinguishable. They are, by construction
 *     rather than by a matching pair of strings that could drift apart.
 *
 *  2. ANTI-EVICTION. The limiter's sender map is a bounded LRU, so eviction is
 *     unavoidable and an evicted sender returns with a FRESH budget. If arbitrary
 *     inbound ids could occupy slots, an attacker could flood random ids, evict
 *     the real operator's buckets, and hand the operator a clean budget on
 *     demand — the limiter would become the instrument for defeating the limit.
 *     Only allowlisted ids can take a slot, so the map cannot be churned from
 *     outside, and the practical bound is the allowlist size rather than 1000.
 *
 * The LRU bound is still enforced in the primitive regardless, because a
 * component whose memory safety depends on who calls it is a landmine for the
 * next caller, and because the allowlist is configuration that can grow.
 */

import type { ParseResult } from './command-parser.ts';
import type { RateClass } from './rate-limit.ts';

/** Commands that the limiter may never refuse. */
export const SAFETY_COMMANDS: readonly string[] = Object.freeze(['emergency-stop']);

/**
 * Commands that read state without changing it. `/help` and `/start` are here
 * too: they are answered locally and touch nothing at all.
 */
export const READONLY_COMMANDS: readonly string[] = Object.freeze([
  'start',
  'help',
  'status',
  'agents',
  'tasks',
  'cost',
  'health',
  'backups',
  'updates',
]);

/**
 * Assigns an inbound message its budget.
 *
 * Anything unrecognised — a parse failure, free text, an unknown command — is
 * `standard`. That is the fail-closed direction: an operator repeatedly typing
 * something the parser rejects still costs an outbound error reply, and garbage
 * must never be cheaper to send than real work.
 */
export function classifyRateClass(parse: ParseResult): RateClass {
  if (!parse.ok) return 'standard';
  if (parse.kind === 'simple') {
    if (SAFETY_COMMANDS.includes(parse.command)) return 'safety';
    if (READONLY_COMMANDS.includes(parse.command)) return 'readonly';
    return 'standard';
  }
  // `/task <id>` is a report, not a control action — the dispatcher routes it to
  // `tasks.report`, so it is budgeted like the other reports.
  if (parse.kind === 'id' && parse.command === 'task') return 'readonly';
  return 'standard';
}

/**
 * The one message an over-budget operator gets. Sent at most once per notice
 * window. It names the escape hatches on purpose: an operator who has just been
 * throttled needs to know that `/status` and `/emergency-stop` still work.
 *
 * It leaks nothing an allowlisted operator does not already have from `/help`,
 * and it is never sent to a sender who is not on the allowlist — see
 * `dispatcher.ts`, where the allowlist check runs strictly before this one.
 */
export function rateLimitedMessage(retryAfterSeconds: number): string {
  return (
    `Too many requests. Wait about ${retryAfterSeconds}s and try again. ` +
    'Read-only commands such as /status and /health still work, and /emergency-stop is never throttled.'
  );
}

/**
 * The inline-button equivalent. Telegram caps a callback answer at 200
 * characters and shows it as a toast, so it is shorter and self-contained.
 */
export const RATE_LIMIT_CALLBACK_MESSAGE =
  'Too many requests. Wait a moment, then press the button again.';
