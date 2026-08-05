/**
 * Tests for timing.ts — in particular TimeoutError, the other exported error type in
 * this package.
 *
 * Why this file was added: an audit of every error type in the package found that
 * `timing.ts` had no test file at all. TimeoutError was exercised only indirectly —
 * constructed in retry.test.ts as classifier input, and matched in
 * circuit-breaker.test.ts by `{ name: 'TimeoutError' }`. Its own properties (`label`,
 * `timeout_ms`) and the `isTimeoutError` guard were never asserted, so a refactor could
 * change what callers receive without failing anything.
 *
 * No real sleeping happens here: every timer is injected.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { hang, isTimeoutError, TimeoutError, withTimeout } from './timing.ts';
import type { TimerFactory, TimerHandle } from './timing.ts';

/** A timer that fires at once and counts cancellations, so we can prove cleanup. */
function countingTimer(fires: boolean): {
  readonly factory: TimerFactory;
  readonly requested: readonly number[];
  cancels(): number;
} {
  const requested: number[] = [];
  let cancelled = 0;
  const factory: TimerFactory = (ms) => {
    requested.push(ms);
    const handle: TimerHandle = {
      done: fires ? Promise.resolve() : new Promise<void>(() => {}),
      cancel: () => {
        cancelled += 1;
      },
    };
    return handle;
  };
  return { factory, requested, cancels: () => cancelled };
}

test('TimeoutError carries its label and timeout, and is a real Error', () => {
  const err = new TimeoutError('health:n8n', 3_000);

  assert.ok(err instanceof Error);
  assert.ok(err instanceof TimeoutError);
  assert.equal(err.name, 'TimeoutError');
  assert.equal(err.label, 'health:n8n');
  assert.equal(err.timeout_ms, 3_000);
  assert.equal(err.message, 'health:n8n timed out after 3000ms');
  assert.equal(Object.getPrototypeOf(TimeoutError), Error);
  // The subclass fields survive Node's type stripping.
  assert.equal(Object.prototype.hasOwnProperty.call(err, 'label'), true);
  assert.equal(Object.prototype.hasOwnProperty.call(err, 'timeout_ms'), true);
});

test('isTimeoutError is stricter than a name check', () => {
  assert.equal(isTimeoutError(new TimeoutError('x', 1)), true);

  // A look-alike: same `name`, not the class. circuit-breaker.test.ts matches timeouts
  // by name, so it is worth pinning that the guard itself is not fooled by one.
  const lookAlike = new Error('x timed out after 1ms');
  lookAlike.name = 'TimeoutError';
  assert.equal(isTimeoutError(lookAlike), false);

  assert.equal(isTimeoutError(new Error('boom')), false);
  assert.equal(isTimeoutError('TimeoutError'), false);
  assert.equal(isTimeoutError(null), false);
  assert.equal(isTimeoutError(undefined), false);
  assert.equal(isTimeoutError({ name: 'TimeoutError', timeout_ms: 1 }), false);
});

test('withTimeout rejects with a real TimeoutError carrying the label and budget', async () => {
  const timer = countingTimer(true);
  const thrown = await withTimeout(hang<string>(), 250, 'probe:litellm', timer.factory).then(
    () => null,
    (error: unknown) => error,
  );

  assert.ok(isTimeoutError(thrown), 'withTimeout did not reject with a TimeoutError');
  assert.equal(thrown.label, 'probe:litellm');
  assert.equal(thrown.timeout_ms, 250);
  assert.deepEqual([...timer.requested], [250], 'the timer was not asked for the budget');
  assert.equal(timer.cancels(), 1, 'the timer handle leaked on the timeout path');
});

test('withTimeout resolves the work and still cancels the timer', async () => {
  const timer = countingTimer(false);
  const value = await withTimeout(Promise.resolve('ok'), 500, 'probe:fast', timer.factory);

  assert.equal(value, 'ok');
  assert.equal(timer.cancels(), 1, 'a fast success left a live timer handle');
});

test('a rejecting operation propagates its own error, not a TimeoutError', async () => {
  // Otherwise every downstream failure would be misreported as slowness.
  const timer = countingTimer(false);
  const inner = new Error('ECONNREFUSED');
  const thrown = await withTimeout(Promise.reject(inner), 500, 'probe:down', timer.factory).then(
    () => null,
    (error: unknown) => error,
  );

  assert.equal(thrown, inner);
  assert.equal(isTimeoutError(thrown), false);
  assert.equal(timer.cancels(), 1);
});
