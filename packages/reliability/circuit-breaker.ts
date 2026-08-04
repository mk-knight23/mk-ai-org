/**
 * Circuit breaker: closed -> open -> half_open -> closed. Owner: Team I (I2).
 *
 * The state machine is pure: every transition function takes a snapshot and returns
 * a NEW snapshot. `createBreaker` is the thin stateful shell that holds the current
 * snapshot and wraps a call.
 *
 * Failure accounting uses a rolling window of failure timestamps, so a slow trickle
 * of failures spread over hours never trips the breaker.
 */

import type { Clock, TimerFactory } from './timing.ts';
import { isTimeoutError, withTimeout } from './timing.ts';

export const BREAKER_STATES = ['closed', 'open', 'half_open'] as const;
export type BreakerState = (typeof BREAKER_STATES)[number];

export interface BreakerConfig {
  /** Failures inside the rolling window that trip the breaker. */
  readonly failure_threshold: number;
  readonly rolling_window_ms: number;
  /** How long the breaker stays open before allowing trial calls. */
  readonly cooldown_ms: number;
  /** Concurrent trial calls permitted while half open. */
  readonly half_open_max_calls: number;
  /** Consecutive half-open successes required to close. */
  readonly success_threshold: number;
  /** A call slower than this counts as a failure. */
  readonly call_timeout_ms: number;
}

export const DEFAULT_BREAKER_CONFIG: BreakerConfig = Object.freeze({
  failure_threshold: 5,
  rolling_window_ms: 60_000,
  cooldown_ms: 30_000,
  half_open_max_calls: 1,
  success_threshold: 2,
  call_timeout_ms: 20_000,
});

export interface BreakerSnapshot {
  readonly name: string;
  readonly state: BreakerState;
  /** Failure timestamps still inside the rolling window. */
  readonly failure_times: readonly number[];
  readonly opened_at: number | null;
  readonly half_open_successes: number;
  readonly half_open_in_flight: number;
  readonly total_rejected: number;
  readonly last_reason: string | null;
}

export class CircuitOpenError extends Error {
  readonly breaker: string;
  readonly retry_after_ms: number;
  constructor(name: string, retryAfterMs: number) {
    super(`circuit "${name}" is open; retry in ${retryAfterMs}ms`);
    this.name = 'CircuitOpenError';
    this.breaker = name;
    this.retry_after_ms = retryAfterMs;
  }
}

export function isCircuitOpenError(err: unknown): err is CircuitOpenError {
  return err instanceof CircuitOpenError;
}

export function initBreaker(name: string): BreakerSnapshot {
  return Object.freeze({
    name,
    state: 'closed' as BreakerState,
    failure_times: Object.freeze([]) as readonly number[],
    opened_at: null,
    half_open_successes: 0,
    half_open_in_flight: 0,
    total_rejected: 0,
    last_reason: null,
  });
}

function next(base: BreakerSnapshot, patch: Partial<BreakerSnapshot>): BreakerSnapshot {
  return Object.freeze({ ...base, ...patch });
}

function pruneFailures(times: readonly number[], now: number, windowMs: number): readonly number[] {
  const cutoff = now - windowMs;
  return times.filter((t) => t > cutoff);
}

export interface AdmissionResult {
  readonly snapshot: BreakerSnapshot;
  readonly admitted: boolean;
  readonly reason: string;
  /** Milliseconds until the next trial is allowed. 0 when admitted. */
  readonly retry_after_ms: number;
}

/**
 * Decides whether a call may proceed and records the half-open trial slot.
 * Pure: returns the snapshot the caller must keep.
 */
export function admit(
  snap: BreakerSnapshot,
  cfg: BreakerConfig,
  now: number,
): AdmissionResult {
  if (snap.state === 'open') {
    const elapsed = now - (snap.opened_at ?? now);
    if (elapsed < cfg.cooldown_ms) {
      const retry = cfg.cooldown_ms - elapsed;
      return {
        snapshot: next(snap, { total_rejected: snap.total_rejected + 1 }),
        admitted: false,
        reason: `open: cooling down for ${retry}ms`,
        retry_after_ms: retry,
      };
    }
    // Cooldown elapsed: first caller becomes the trial.
    return {
      snapshot: next(snap, {
        state: 'half_open',
        half_open_successes: 0,
        half_open_in_flight: 1,
        last_reason: 'cooldown elapsed; probing with trial call',
      }),
      admitted: true,
      reason: 'half_open trial admitted',
      retry_after_ms: 0,
    };
  }

  if (snap.state === 'half_open') {
    if (snap.half_open_in_flight >= cfg.half_open_max_calls) {
      return {
        snapshot: next(snap, { total_rejected: snap.total_rejected + 1 }),
        admitted: false,
        reason: `half_open: trial capacity ${cfg.half_open_max_calls} in use`,
        retry_after_ms: cfg.cooldown_ms,
      };
    }
    return {
      snapshot: next(snap, { half_open_in_flight: snap.half_open_in_flight + 1 }),
      admitted: true,
      reason: 'half_open trial admitted',
      retry_after_ms: 0,
    };
  }

  return { snapshot: snap, admitted: true, reason: 'closed', retry_after_ms: 0 };
}

export function recordSuccess(
  snap: BreakerSnapshot,
  cfg: BreakerConfig,
  now: number,
): BreakerSnapshot {
  if (snap.state === 'half_open') {
    const successes = snap.half_open_successes + 1;
    const inFlight = Math.max(0, snap.half_open_in_flight - 1);
    if (successes >= cfg.success_threshold) {
      return next(snap, {
        state: 'closed',
        failure_times: Object.freeze([]) as readonly number[],
        opened_at: null,
        half_open_successes: 0,
        half_open_in_flight: 0,
        last_reason: `closed after ${successes} half-open successes`,
      });
    }
    return next(snap, {
      half_open_successes: successes,
      half_open_in_flight: inFlight,
      last_reason: `half_open success ${successes}/${cfg.success_threshold}`,
    });
  }

  return next(snap, {
    failure_times: pruneFailures(snap.failure_times, now, cfg.rolling_window_ms),
    last_reason: 'success',
  });
}

export function recordFailure(
  snap: BreakerSnapshot,
  cfg: BreakerConfig,
  now: number,
  detail: string,
): BreakerSnapshot {
  if (snap.state === 'half_open') {
    // A single trial failure re-opens immediately and restarts the cooldown.
    return next(snap, {
      state: 'open',
      opened_at: now,
      half_open_successes: 0,
      half_open_in_flight: 0,
      failure_times: Object.freeze([now]) as readonly number[],
      last_reason: `re-opened by half-open failure: ${detail}`,
    });
  }

  const times = Object.freeze([...pruneFailures(snap.failure_times, now, cfg.rolling_window_ms), now]);
  if (times.length >= cfg.failure_threshold) {
    return next(snap, {
      state: 'open',
      opened_at: now,
      failure_times: times,
      half_open_successes: 0,
      half_open_in_flight: 0,
      last_reason: `opened at ${times.length}/${cfg.failure_threshold} failures: ${detail}`,
    });
  }
  return next(snap, {
    failure_times: times,
    last_reason: `failure ${times.length}/${cfg.failure_threshold}: ${detail}`,
  });
}

export interface BreakerDeps {
  readonly clock: Clock;
  readonly timer: TimerFactory;
}

export interface Breaker {
  /** Runs `fn` under the breaker. Throws CircuitOpenError without calling fn while open. */
  exec<T>(fn: () => Promise<T>): Promise<T>;
  snapshot(): BreakerSnapshot;
  /** Forces the breaker open, e.g. from a supervisor escalation. */
  trip(detail: string): void;
  reset(): void;
}

export function createBreaker(
  name: string,
  cfg: BreakerConfig,
  deps: BreakerDeps,
): Breaker {
  let snap = initBreaker(name);

  return {
    snapshot: () => snap,

    trip: (detail: string) => {
      snap = Object.freeze({
        ...snap,
        state: 'open' as BreakerState,
        opened_at: deps.clock(),
        half_open_in_flight: 0,
        half_open_successes: 0,
        last_reason: `tripped manually: ${detail}`,
      });
    },

    reset: () => {
      snap = initBreaker(name);
    },

    exec: async <T>(fn: () => Promise<T>): Promise<T> => {
      const decision = admit(snap, cfg, deps.clock());
      snap = decision.snapshot;
      if (!decision.admitted) {
        throw new CircuitOpenError(name, decision.retry_after_ms);
      }
      try {
        const value = await withTimeout(fn(), cfg.call_timeout_ms, `breaker:${name}`, deps.timer);
        snap = recordSuccess(snap, cfg, deps.clock());
        return value;
      } catch (error) {
        const detail = isTimeoutError(error)
          ? `timeout after ${cfg.call_timeout_ms}ms`
          : describe(error);
        snap = recordFailure(snap, cfg, deps.clock(), detail);
        throw error;
      }
    },
  };
}

function describe(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}
