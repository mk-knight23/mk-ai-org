/**
 * Bounded retry with exponential backoff + jitter. Owner: Team I (I2).
 *
 * Three independent stop conditions, all required:
 *   1. attempt cap        — never more than `max_attempts` calls
 *   2. total deadline     — never keep a task waiting past `total_deadline_ms`
 *   3. failure class      — auth / validation / policy failures never retry
 *
 * Retrying a validation or policy failure burns budget for a guaranteed-identical
 * result, so the classifier fails those immediately.
 */

import type { Clock, TimerFactory } from './timing.ts';
import { isTimeoutError } from './timing.ts';

export const FAILURE_CLASSES = [
  'retryable',
  'timeout',
  'rate_limited',
  'auth',
  'validation',
  'policy',
  'fatal',
] as const;
export type FailureClass = (typeof FAILURE_CLASSES)[number];

/** Classes that must never be retried. */
export const NON_RETRYABLE_CLASSES: readonly FailureClass[] = Object.freeze([
  'auth',
  'validation',
  'policy',
  'fatal',
]);

export function isRetryable(cls: FailureClass): boolean {
  return !NON_RETRYABLE_CLASSES.includes(cls);
}

export interface RetryConfig {
  readonly max_attempts: number;
  readonly base_delay_ms: number;
  readonly max_delay_ms: number;
  readonly backoff_factor: number;
  /** 0 = no jitter, 0.5 = +/-50% of the computed delay. */
  readonly jitter_ratio: number;
  /** Wall-clock budget across all attempts including backoff waits. */
  readonly total_deadline_ms: number;
}

export const DEFAULT_RETRY_CONFIG: RetryConfig = Object.freeze({
  max_attempts: 4,
  base_delay_ms: 500,
  max_delay_ms: 30_000,
  backoff_factor: 2,
  jitter_ratio: 0.2,
  total_deadline_ms: 120_000,
});

export interface RetryDeps {
  readonly clock: Clock;
  readonly timer: TimerFactory;
  /** Returns a value in [0,1). Injected so backoff is deterministic in tests. */
  readonly jitter: () => number;
  readonly classify?: (error: unknown) => FailureClass;
}

export const RETRY_STOP_REASONS = [
  'succeeded',
  'attempts_exhausted',
  'deadline_exceeded',
  'non_retryable',
] as const;
export type RetryStopReason = (typeof RETRY_STOP_REASONS)[number];

export interface RetryOutcome<T> {
  readonly ok: boolean;
  readonly value: T | null;
  readonly attempts: number;
  /** Backoff delays actually requested, in order. */
  readonly delays: readonly number[];
  readonly stop_reason: RetryStopReason;
  readonly failure_class: FailureClass | null;
  readonly error: unknown;
  readonly reason: string;
}

/**
 * Default classifier. Recognises an explicit `failure_class` property first, then
 * falls back to message and HTTP-status heuristics.
 */
export function defaultClassify(error: unknown): FailureClass {
  if (isTimeoutError(error)) return 'timeout';

  const asRecord = (error ?? {}) as Record<string, unknown>;
  const declared = asRecord.failure_class;
  if (typeof declared === 'string' && (FAILURE_CLASSES as readonly string[]).includes(declared)) {
    return declared as FailureClass;
  }

  const status = typeof asRecord.status === 'number' ? asRecord.status : null;
  if (status !== null) {
    if (status === 401 || status === 403) return 'auth';
    if (status === 400 || status === 422) return 'validation';
    if (status === 429) return 'rate_limited';
    if (status >= 500) return 'retryable';
  }

  const msg = (error instanceof Error ? error.message : String(error)).toLowerCase();
  if (msg.includes('unauthorized') || msg.includes('invalid api key') || msg.includes('forbidden')) {
    return 'auth';
  }
  if (msg.includes('policy violation') || msg.includes('not permitted') || msg.includes('prohibited')) {
    return 'policy';
  }
  if (msg.includes('validation') || msg.includes('schema') || msg.includes('malformed')) {
    return 'validation';
  }
  if (msg.includes('timeout') || msg.includes('timed out')) return 'timeout';
  if (msg.includes('rate limit')) return 'rate_limited';
  return 'retryable';
}

/**
 * Delay for the given 1-based attempt number, before jitter.
 * attempt 1 -> base, attempt 2 -> base*factor, capped at max_delay_ms.
 */
export function baseBackoffMs(attempt: number, cfg: RetryConfig): number {
  const raw = cfg.base_delay_ms * Math.pow(cfg.backoff_factor, Math.max(0, attempt - 1));
  return Math.min(cfg.max_delay_ms, Math.round(raw));
}

/** Applies symmetric jitter: jitter()==0.5 returns the un-jittered delay. */
export function jitteredBackoffMs(attempt: number, cfg: RetryConfig, jitter: () => number): number {
  const base = baseBackoffMs(attempt, cfg);
  if (cfg.jitter_ratio <= 0) return base;
  const factor = 1 + cfg.jitter_ratio * (jitter() * 2 - 1);
  return Math.max(0, Math.round(base * factor));
}

export async function runWithRetry<T>(
  fn: (attempt: number) => Promise<T>,
  cfg: RetryConfig,
  deps: RetryDeps,
): Promise<RetryOutcome<T>> {
  const classify = deps.classify ?? defaultClassify;
  const startedAt = deps.clock();
  const delays: number[] = [];
  let lastError: unknown = null;
  let lastClass: FailureClass | null = null;

  for (let attempt = 1; attempt <= cfg.max_attempts; attempt += 1) {
    try {
      const value = await fn(attempt);
      return {
        ok: true,
        value,
        attempts: attempt,
        delays: Object.freeze([...delays]),
        stop_reason: 'succeeded',
        failure_class: null,
        error: null,
        reason: `succeeded on attempt ${attempt}`,
      };
    } catch (error) {
      lastError = error;
      lastClass = classify(error);

      if (!isRetryable(lastClass)) {
        return fail(
          lastError,
          lastClass,
          attempt,
          delays,
          'non_retryable',
          `attempt ${attempt} failed with non-retryable class "${lastClass}"; not retrying`,
        );
      }

      if (attempt === cfg.max_attempts) {
        return fail(
          lastError,
          lastClass,
          attempt,
          delays,
          'attempts_exhausted',
          `gave up after ${attempt} attempts (cap ${cfg.max_attempts})`,
        );
      }

      const delay = jitteredBackoffMs(attempt, cfg, deps.jitter);
      const elapsed = deps.clock() - startedAt;
      if (elapsed + delay >= cfg.total_deadline_ms) {
        return fail(
          lastError,
          lastClass,
          attempt,
          delays,
          'deadline_exceeded',
          `stopping after ${attempt} attempts: ${elapsed}ms elapsed + ${delay}ms backoff would exceed the ${cfg.total_deadline_ms}ms deadline`,
        );
      }

      delays.push(delay);
      const t = deps.timer(delay);
      try {
        await t.done;
      } finally {
        t.cancel();
      }
    }
  }

  // Unreachable for max_attempts >= 1; kept so the function is total.
  return fail(
    lastError,
    lastClass,
    cfg.max_attempts,
    delays,
    'attempts_exhausted',
    `max_attempts (${cfg.max_attempts}) must be at least 1`,
  );
}

function fail<T>(
  error: unknown,
  failureClass: FailureClass | null,
  attempts: number,
  delays: readonly number[],
  stopReason: RetryStopReason,
  reason: string,
): RetryOutcome<T> {
  return {
    ok: false,
    value: null,
    attempts,
    delays: Object.freeze([...delays]),
    stop_reason: stopReason,
    failure_class: failureClass,
    error,
    reason,
  };
}

/** Convenience for callers that want a thrown error rather than an outcome object. */
export class RetryExhaustedError extends Error {
  readonly attempts: number;
  readonly stop_reason: RetryStopReason;
  readonly failure_class: FailureClass | null;
  /** Narrows the optional `Error.cause` to a value this class always sets. */
  override readonly cause: unknown;
  constructor(outcome: RetryOutcome<unknown>) {
    super(outcome.reason);
    this.name = 'RetryExhaustedError';
    this.attempts = outcome.attempts;
    this.stop_reason = outcome.stop_reason;
    this.failure_class = outcome.failure_class;
    this.cause = outcome.error;
  }
}
