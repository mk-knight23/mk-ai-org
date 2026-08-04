/**
 * Budget and loop enforcement. Owner: Team I (I5).
 *
 * Every limit in the frozen BUDGET contract is enforced here, and this is the only
 * place that decides allow / warn / block. Two rules that are easy to get wrong:
 *
 *  - the MONTHLY hard stop BLOCKS new spend; it does not warn;
 *  - a read-only status request is still served while stopped, so an operator can
 *    always find out why the system refused to work.
 */

import { BUDGET } from '../contracts/budget.ts';
import type { BudgetState, BudgetVerdict } from '../contracts/budget.ts';
import type { TaskState } from '../contracts/task.ts';

export const JOB_KINDS = ['read_only', 'routine', 'heavy'] as const;
export type JobKind = (typeof JOB_KINDS)[number];

export interface BudgetRequest {
  readonly kind: JobKind;
  /** Estimated spend for this task in USD. Read-only requests pass 0. */
  readonly estimated_usd: number;
  readonly premium_requested: boolean;
  /** True only when an operator explicitly enabled the premium tier. */
  readonly premium_enabled: boolean;
  readonly iterations: number;
  readonly execution_seconds: number;
  readonly context_tokens: number;
}

export function readOnlyRequest(): BudgetRequest {
  return Object.freeze({
    kind: 'read_only' as JobKind,
    estimated_usd: 0,
    premium_requested: false,
    premium_enabled: BUDGET.PREMIUM_ENABLED_BY_DEFAULT,
    iterations: 0,
    execution_seconds: 0,
    context_tokens: 0,
  });
}

function verdict(decision: BudgetVerdict['decision'], reason: string): BudgetVerdict {
  return Object.freeze({ decision, reason });
}

function perTaskTarget(kind: JobKind): number {
  return kind === 'heavy' ? BUDGET.HEAVY_TASK_TARGET_USD : BUDGET.ROUTINE_TASK_TARGET_USD;
}

/**
 * Evaluates a request against spend state and the hard limits.
 * Blocking conditions are checked before warning conditions.
 */
export function evaluateBudget(state: BudgetState, req: BudgetRequest): BudgetVerdict {
  // Read-only status reads never spend and must survive both the hard stop and the
  // emergency stop, otherwise the operator is locked out of their own diagnostics.
  if (req.kind === 'read_only') {
    return verdict('allow', 'read-only status request: no spend, always permitted');
  }

  if (state.emergency_stopped) {
    return verdict('block', 'emergency stop is engaged: no new spending work is admitted');
  }

  const projectedMonth = state.month_spent_usd + req.estimated_usd;
  if (state.month_spent_usd >= BUDGET.MONTHLY_HARD_STOP_USD) {
    return verdict(
      'block',
      `monthly hard stop reached: $${state.month_spent_usd.toFixed(2)} spent of $${BUDGET.MONTHLY_HARD_STOP_USD} cap`,
    );
  }
  if (projectedMonth > BUDGET.MONTHLY_HARD_STOP_USD) {
    return verdict(
      'block',
      `would breach the monthly hard stop: $${state.month_spent_usd.toFixed(2)} + $${req.estimated_usd.toFixed(2)} > $${BUDGET.MONTHLY_HARD_STOP_USD}`,
    );
  }

  if (req.premium_requested && !req.premium_enabled) {
    return verdict(
      'block',
      'premium model tier is disabled by default and was not explicitly enabled by an operator',
    );
  }

  if (req.iterations > BUDGET.MAX_AGENT_ITERATIONS) {
    return verdict(
      'block',
      `iteration cap exceeded: ${req.iterations} > ${BUDGET.MAX_AGENT_ITERATIONS}`,
    );
  }
  if (req.execution_seconds > BUDGET.MAX_EXECUTION_SECONDS) {
    return verdict(
      'block',
      `execution time cap exceeded: ${req.execution_seconds}s > ${BUDGET.MAX_EXECUTION_SECONDS}s`,
    );
  }
  if (req.context_tokens > BUDGET.MAX_CONTEXT_TOKENS_PER_TASK) {
    return verdict(
      'block',
      `context cap exceeded: ${req.context_tokens} tokens > ${BUDGET.MAX_CONTEXT_TOKENS_PER_TASK}`,
    );
  }
  if (req.kind === 'heavy' && state.running_expensive_jobs >= BUDGET.MAX_CONCURRENT_EXPENSIVE_JOBS) {
    return verdict(
      'block',
      `concurrency cap reached: ${state.running_expensive_jobs} expensive job(s) already running, limit ${BUDGET.MAX_CONCURRENT_EXPENSIVE_JOBS}`,
    );
  }

  const target = perTaskTarget(req.kind);
  if (req.estimated_usd > target) {
    return verdict(
      'warn',
      `estimate $${req.estimated_usd.toFixed(2)} exceeds the ${req.kind} per-task target of $${target}`,
    );
  }
  if (projectedMonth > BUDGET.MONTHLY_WARNING_USD) {
    return verdict(
      'warn',
      `monthly warning threshold crossed: projected $${projectedMonth.toFixed(2)} > $${BUDGET.MONTHLY_WARNING_USD}`,
    );
  }
  const projectedDay = state.day_spent_usd + req.estimated_usd;
  if (projectedDay > BUDGET.DAILY_WARNING_USD) {
    return verdict(
      'warn',
      `daily warning threshold crossed: projected $${projectedDay.toFixed(2)} > $${BUDGET.DAILY_WARNING_USD}`,
    );
  }

  return verdict(
    'allow',
    `within limits: projected month $${projectedMonth.toFixed(2)} of $${BUDGET.MONTHLY_HARD_STOP_USD}, day $${projectedDay.toFixed(2)} of $${BUDGET.DAILY_WARNING_USD}`,
  );
}

/* ------------------------------------------------------------------ *
 * Loop detection
 * ------------------------------------------------------------------ */

/** Identical failing actions tolerated before the task is quarantined. */
export const MAX_REPEATED_FAILING_ACTIONS = 3;
/** How many recent action fingerprints are retained per task. */
export const ACTION_HISTORY_WINDOW = 12;

export const ACTION_OUTCOMES = ['ok', 'fail'] as const;
export type ActionOutcome = (typeof ACTION_OUTCOMES)[number];

export interface ActionRecord {
  readonly fingerprint: string;
  readonly outcome: ActionOutcome;
}

export interface LoopState {
  readonly task_id: string;
  readonly iterations: number;
  readonly history: readonly ActionRecord[];
}

export function initLoopState(taskId: string): LoopState {
  return Object.freeze({ task_id: taskId, iterations: 0, history: Object.freeze([]) as readonly ActionRecord[] });
}

/**
 * Appends one action attempt. Immutable: returns a new LoopState.
 * A successful action clears the consecutive-failure streak for that fingerprint.
 */
export function recordAction(
  state: LoopState,
  fingerprint: string,
  outcome: ActionOutcome,
): LoopState {
  const appended = [...state.history, Object.freeze({ fingerprint, outcome })];
  const trimmed = appended.slice(Math.max(0, appended.length - ACTION_HISTORY_WINDOW));
  return Object.freeze({
    task_id: state.task_id,
    iterations: state.iterations + 1,
    history: Object.freeze(trimmed),
  });
}

/** Length of the trailing run of failures sharing the newest fingerprint. */
export function repeatedFailureStreak(state: LoopState): number {
  const last = state.history[state.history.length - 1];
  if (last === undefined || last.outcome !== 'fail') return 0;
  let streak = 0;
  for (let i = state.history.length - 1; i >= 0; i -= 1) {
    const entry = state.history[i];
    if (entry === undefined) break;
    if (entry.outcome !== 'fail' || entry.fingerprint !== last.fingerprint) break;
    streak += 1;
  }
  return streak;
}

export interface LoopVerdict {
  readonly quarantine: boolean;
  /** Recommended next task state. Deterministic code applies the transition. */
  readonly next_state: TaskState | null;
  readonly reason: string;
  readonly streak: number;
}

/**
 * A task that repeats the same failing action, or blows the iteration cap, is
 * quarantined for operator review rather than retried — retrying a deterministic
 * failure only spends money to reproduce it.
 */
export function evaluateLoop(state: LoopState): LoopVerdict {
  if (state.iterations > BUDGET.MAX_AGENT_ITERATIONS) {
    return Object.freeze({
      quarantine: true,
      next_state: 'quarantined' as TaskState,
      reason: `iteration cap exceeded: ${state.iterations} > ${BUDGET.MAX_AGENT_ITERATIONS}`,
      streak: repeatedFailureStreak(state),
    });
  }
  const streak = repeatedFailureStreak(state);
  if (streak >= MAX_REPEATED_FAILING_ACTIONS) {
    const last = state.history[state.history.length - 1];
    return Object.freeze({
      quarantine: true,
      next_state: 'quarantined' as TaskState,
      reason: `runaway loop: action "${last?.fingerprint ?? 'unknown'}" failed ${streak} times in a row (limit ${MAX_REPEATED_FAILING_ACTIONS})`,
      streak,
    });
  }
  return Object.freeze({
    quarantine: false,
    next_state: null,
    reason: `no loop detected: ${state.iterations}/${BUDGET.MAX_AGENT_ITERATIONS} iterations, failure streak ${streak}`,
    streak,
  });
}

/** Stable fingerprint for loop comparison: same tool + same arguments = same action. */
export function actionFingerprint(tool: string, args: unknown): string {
  return `${tool}:${stableStringify(args)}`;
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>).sort((a, b) =>
    a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0,
  );
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(',')}}`;
}
