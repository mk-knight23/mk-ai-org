/**
 * Injectable time primitives. Owner: Team I (reliability).
 *
 * Every timing-dependent component in this package takes a `Clock` and a
 * `TimerFactory` so behaviour is deterministic under test. Production code
 * passes `systemClock` / `realTimer`; tests pass fakes from `./fakes.ts`.
 */

/** Milliseconds since the epoch. */
export type Clock = () => number;

export interface TimerHandle {
  /** Resolves when the timer elapses. Never rejects. */
  readonly done: Promise<void>;
  /** Releases the underlying handle so the process can exit. Idempotent. */
  cancel(): void;
}

export type TimerFactory = (ms: number) => TimerHandle;

export const systemClock: Clock = () => Date.now();

export const realTimer: TimerFactory = (ms) => {
  let handle: ReturnType<typeof setTimeout> | null = null;
  const done = new Promise<void>((resolve) => {
    handle = setTimeout(resolve, Math.max(0, ms));
  });
  return {
    done,
    cancel: () => {
      if (handle !== null) {
        clearTimeout(handle);
        handle = null;
      }
    },
  };
};

export class TimeoutError extends Error {
  readonly label: string;
  readonly timeout_ms: number;
  constructor(label: string, timeoutMs: number) {
    super(`${label} timed out after ${timeoutMs}ms`);
    this.name = 'TimeoutError';
    this.label = label;
    this.timeout_ms = timeoutMs;
  }
}

export function isTimeoutError(err: unknown): err is TimeoutError {
  return err instanceof TimeoutError;
}

/**
 * Races `work` against a timer. Rejects with TimeoutError when the timer wins.
 * The timer is always cancelled so a slow-but-successful call leaves no handle.
 *
 * NOTE: a rejected `work` promise cannot be cancelled — this bounds how long the
 * caller waits, not how long the underlying operation runs.
 */
export async function withTimeout<T>(
  work: Promise<T>,
  timeoutMs: number,
  label: string,
  timer: TimerFactory,
): Promise<T> {
  const t = timer(timeoutMs);
  try {
    return await Promise.race([
      work,
      t.done.then((): never => {
        throw new TimeoutError(label, timeoutMs);
      }),
    ]);
  } finally {
    t.cancel();
  }
}

/** Never-settling promise used to model a hung dependency in tests. */
export function hang<T>(): Promise<T> {
  return new Promise<T>(() => {});
}

export function isoAt(clock: Clock): string {
  return new Date(clock()).toISOString();
}
