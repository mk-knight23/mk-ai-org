/**
 * Deterministic test doubles for the reliability package. Owner: Team I.
 *
 * Not a .test.ts file because several suites import these. Nothing here is used
 * by production code paths.
 */

import type { Clock, TimerFactory, TimerHandle } from './timing.ts';

export interface ManualClock {
  readonly now: Clock;
  advance(ms: number): void;
  set(ms: number): void;
}

export function manualClock(startMs: number = 1_700_000_000_000): ManualClock {
  let t = startMs;
  return {
    now: () => t,
    advance: (ms) => {
      t += ms;
    },
    set: (ms) => {
      t = ms;
    },
  };
}

const resolved: TimerHandle = { done: Promise.resolve(), cancel: () => {} };

/** Every timer elapses immediately: use to prove timeout paths without sleeping. */
export const immediateTimer: TimerFactory = () => resolved;

/** No timer ever elapses: use to prove the happy path is not cut short. */
export const neverTimer: TimerFactory = () => ({
  done: new Promise<void>(() => {}),
  cancel: () => {},
});

export interface RecordingTimer {
  readonly factory: TimerFactory;
  /** Delays requested, in order. */
  readonly delays: readonly number[];
}

/**
 * Records requested delays and resolves immediately, optionally advancing a
 * manual clock by the requested amount so deadline logic still behaves as if
 * time had passed. No real sleeping occurs.
 */
export function recordingTimer(clock?: ManualClock): RecordingTimer {
  const delays: number[] = [];
  const factory: TimerFactory = (ms) => {
    delays.push(ms);
    if (clock) clock.advance(ms);
    return resolved;
  };
  return { factory, delays };
}

/** Deterministic id source so event envelopes are comparable in assertions. */
export function sequentialIds(prefix: string = 'id'): () => string {
  let n = 0;
  return () => {
    n += 1;
    return `${prefix}-${n}`;
  };
}

export interface ScriptedResult<T> {
  readonly kind: 'ok' | 'err' | 'hang';
  readonly value?: T;
  readonly error?: unknown;
}

export function ok<T>(value: T): ScriptedResult<T> {
  return { kind: 'ok', value };
}

export function err<T = never>(error: unknown): ScriptedResult<T> {
  return { kind: 'err', error };
}

export function hangs<T = never>(): ScriptedResult<T> {
  return { kind: 'hang' };
}

export interface ScriptedFn<T> {
  /** Async call that plays the script in order; the last entry repeats. */
  readonly call: () => Promise<T>;
  readonly calls: () => number;
}

/** Builds an async function that returns scripted outcomes and counts its calls. */
export function scripted<T>(script: readonly ScriptedResult<T>[]): ScriptedFn<T> {
  let n = 0;
  return {
    call: async () => {
      const step = script[Math.min(n, script.length - 1)];
      n += 1;
      if (step === undefined) throw new Error('scripted() called with an empty script');
      if (step.kind === 'hang') return new Promise<T>(() => {});
      if (step.kind === 'err') throw step.error;
      return step.value as T;
    },
    calls: () => n,
  };
}
