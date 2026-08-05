import test from 'node:test';
import assert from 'node:assert/strict';

import {
  baseBackoffMs,
  defaultClassify,
  isRetryable,
  jitteredBackoffMs,
  RetryExhaustedError,
  runWithRetry,
} from './retry.ts';
import type { RetryConfig, RetryDeps, RetryOutcome } from './retry.ts';
import { manualClock, recordingTimer } from './fakes.ts';
import { TimeoutError } from './timing.ts';

const CFG: RetryConfig = Object.freeze({
  max_attempts: 4,
  base_delay_ms: 100,
  max_delay_ms: 5_000,
  backoff_factor: 2,
  jitter_ratio: 0.2,
  total_deadline_ms: 10_000,
});

/** jitter()==0.5 is the neutral point, so delays equal the un-jittered backoff. */
function deps(clock = manualClock(0), jitter: () => number = () => 0.5): {
  readonly deps: RetryDeps;
  readonly delays: readonly number[];
  readonly clock: ReturnType<typeof manualClock>;
} {
  const timer = recordingTimer(clock);
  return {
    deps: { clock: clock.now, timer: timer.factory, jitter },
    delays: timer.delays,
    clock,
  };
}

function withClass(message: string, cls: string): Error {
  const err = new Error(message) as Error & { failure_class: string };
  err.failure_class = cls;
  return err;
}

test('succeeds on the 3rd attempt', async () => {
  const d = deps();
  let calls = 0;
  const outcome = await runWithRetry(
    async () => {
      calls += 1;
      if (calls < 3) throw new Error('transient upstream error');
      return 'value';
    },
    CFG,
    d.deps,
  );

  assert.equal(outcome.ok, true);
  assert.equal(outcome.value, 'value');
  assert.equal(outcome.attempts, 3);
  assert.equal(calls, 3);
  assert.equal(outcome.stop_reason, 'succeeded');
  assert.deepEqual([...outcome.delays], [100, 200]);
});

test('backoff delays follow the expected exponential sequence', async () => {
  const d = deps();
  const outcome = await runWithRetry(
    async () => {
      throw new Error('always transient');
    },
    CFG,
    d.deps,
  );
  assert.equal(outcome.ok, false);
  // 4 attempts => 3 waits: 100, 200, 400
  assert.deepEqual([...outcome.delays], [100, 200, 400]);
  assert.deepEqual([...d.delays], [100, 200, 400], 'timer received exactly those delays');
});

test('gives up at the attempt cap', async () => {
  const d = deps();
  let calls = 0;
  const outcome = await runWithRetry(
    async () => {
      calls += 1;
      throw new Error('still broken');
    },
    CFG,
    d.deps,
  );
  assert.equal(outcome.ok, false);
  assert.equal(calls, CFG.max_attempts);
  assert.equal(outcome.attempts, CFG.max_attempts);
  assert.equal(outcome.stop_reason, 'attempts_exhausted');
  assert.match(outcome.reason, /gave up after 4 attempts \(cap 4\)/);
});

test('respects the total deadline even when attempts remain', async () => {
  const tight: RetryConfig = { ...CFG, max_attempts: 10, total_deadline_ms: 350 };
  const d = deps();
  let calls = 0;
  const outcome = await runWithRetry(
    async () => {
      calls += 1;
      throw new Error('transient');
    },
    tight,
    d.deps,
  );
  // waits 100 (t=100) then 200 (t=300); the next wait of 400 would pass 350.
  assert.equal(outcome.stop_reason, 'deadline_exceeded');
  assert.deepEqual([...outcome.delays], [100, 200]);
  assert.equal(calls, 3);
  assert.ok(calls < tight.max_attempts, 'stopped before the attempt cap');
  assert.match(outcome.reason, /would exceed the 350ms deadline/);
});

test('never retries a non-retryable class', async () => {
  for (const cls of ['auth', 'validation', 'policy', 'fatal'] as const) {
    const d = deps();
    let calls = 0;
    const outcome = await runWithRetry(
      async () => {
        calls += 1;
        throw withClass(`${cls} problem`, cls);
      },
      CFG,
      d.deps,
    );
    assert.equal(calls, 1, `${cls} must not be retried`);
    assert.equal(outcome.attempts, 1);
    assert.equal(outcome.stop_reason, 'non_retryable');
    assert.equal(outcome.failure_class, cls);
    assert.deepEqual([...outcome.delays], []);
  }
});

test('classifier recognises auth, validation and policy failures without annotation', () => {
  assert.equal(defaultClassify(new Error('Unauthorized: invalid api key')), 'auth');
  assert.equal(defaultClassify(new Error('Request failed schema validation')), 'validation');
  assert.equal(defaultClassify(new Error('policy violation: provider not permitted')), 'policy');
  assert.equal(defaultClassify(new Error('connection reset by peer')), 'retryable');
  assert.equal(defaultClassify(new TimeoutError('provider', 100)), 'timeout');
  assert.equal(defaultClassify(new Error('rate limit exceeded')), 'rate_limited');

  const http = (status: number): unknown => ({ status, message: 'http error' });
  assert.equal(defaultClassify(http(401)), 'auth');
  assert.equal(defaultClassify(http(403)), 'auth');
  assert.equal(defaultClassify(http(422)), 'validation');
  assert.equal(defaultClassify(http(429)), 'rate_limited');
  assert.equal(defaultClassify(http(503)), 'retryable');
});

test('timeouts and rate limits ARE retryable', () => {
  assert.equal(isRetryable('timeout'), true);
  assert.equal(isRetryable('rate_limited'), true);
  assert.equal(isRetryable('auth'), false);
  assert.equal(isRetryable('policy'), false);
});

test('a timeout is retried and can still succeed', async () => {
  const d = deps();
  let calls = 0;
  const outcome = await runWithRetry(
    async () => {
      calls += 1;
      if (calls === 1) throw new TimeoutError('provider', 500);
      return 'recovered';
    },
    CFG,
    d.deps,
  );
  assert.equal(outcome.ok, true);
  assert.equal(outcome.value, 'recovered');
  assert.equal(outcome.attempts, 2);
});

test('backoff is capped by max_delay_ms', () => {
  const capped: RetryConfig = { ...CFG, base_delay_ms: 1_000, max_delay_ms: 2_500 };
  assert.equal(baseBackoffMs(1, capped), 1_000);
  assert.equal(baseBackoffMs(2, capped), 2_000);
  assert.equal(baseBackoffMs(3, capped), 2_500);
  assert.equal(baseBackoffMs(9, capped), 2_500);
});

test('jitter stays inside +/- jitter_ratio and is centred on the base delay', () => {
  const base = baseBackoffMs(2, CFG); // 200
  assert.equal(jitteredBackoffMs(2, CFG, () => 0.5), base);
  assert.equal(jitteredBackoffMs(2, CFG, () => 0), Math.round(base * 0.8));
  assert.equal(jitteredBackoffMs(2, CFG, () => 0.999), Math.round(base * (1 + 0.2 * 0.998)));
  assert.equal(jitteredBackoffMs(2, { ...CFG, jitter_ratio: 0 }, () => 0), base);
});

test('jitter is actually applied to the waits the timer sees', async () => {
  const d = deps(manualClock(0), () => 0); // worst-case low jitter
  const outcome = await runWithRetry(
    async () => {
      throw new Error('transient');
    },
    CFG,
    d.deps,
  );
  assert.deepEqual([...outcome.delays], [80, 160, 320], 'each delay reduced by the 20% jitter floor');
});

test('outcome delays array is frozen', async () => {
  const d = deps();
  const outcome = await runWithRetry(async () => 'x', CFG, d.deps);
  assert.throws(() => {
    (outcome.delays as number[]).push(1);
  }, TypeError);
});
