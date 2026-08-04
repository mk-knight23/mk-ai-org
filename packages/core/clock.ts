/**
 * Injectable identity and time. Services take these as dependencies so tests can
 * make expiry, ordering and id generation deterministic without monkey-patching
 * globals.
 */

import { randomUUID } from 'node:crypto';

export interface Clock {
  /** ISO-8601 UTC with milliseconds. The only timestamp format stored anywhere. */
  now(): string;
  /** Epoch milliseconds, for TTL arithmetic. */
  epochMs(): number;
}

export interface IdSource {
  next(): string;
}

export const systemClock: Clock = Object.freeze({
  now: (): string => new Date().toISOString(),
  epochMs: (): number => Date.now(),
});

export const uuidSource: IdSource = Object.freeze({
  next: (): string => randomUUID(),
});

/**
 * A test clock the test controls, with one deliberate concession to realism:
 * each `now()` read advances by a single millisecond.
 *
 * A truly frozen clock stamps causally ordered events with identical timestamps,
 * which makes the append-only log unorderable and hides real ordering bugs behind
 * an artefact of the fixture. Ticking by 1ms models a real clock (which also moves)
 * while staying fully deterministic. 1ms of drift is irrelevant against a
 * 900-second approval TTL; use advanceSeconds() for anything TTL-sensitive.
 */
export function fixedClock(startIso: string): Clock & { advanceSeconds(seconds: number): void } {
  let current = Date.parse(startIso);
  if (Number.isNaN(current)) throw new TypeError(`fixedClock: unparseable start "${startIso}"`);
  return {
    now: (): string => {
      const stamp = new Date(current).toISOString();
      current += 1;
      return stamp;
    },
    epochMs: (): number => current,
    advanceSeconds: (seconds: number): void => {
      current += Math.round(seconds * 1000);
    },
  };
}

export function addSeconds(iso: string, seconds: number): string {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) throw new TypeError(`addSeconds: unparseable timestamp "${iso}"`);
  return new Date(ms + seconds * 1000).toISOString();
}
