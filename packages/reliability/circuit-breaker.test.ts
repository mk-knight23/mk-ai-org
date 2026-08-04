import test from 'node:test';
import assert from 'node:assert/strict';

import {
  admit,
  createBreaker,
  DEFAULT_BREAKER_CONFIG,
  initBreaker,
  isCircuitOpenError,
  recordFailure,
  recordSuccess,
} from './circuit-breaker.ts';
import type { BreakerConfig } from './circuit-breaker.ts';
import { manualClock, neverTimer, immediateTimer } from './fakes.ts';
import { hang } from './timing.ts';

const CFG: BreakerConfig = Object.freeze({
  failure_threshold: 3,
  rolling_window_ms: 10_000,
  cooldown_ms: 5_000,
  half_open_max_calls: 1,
  success_threshold: 2,
  call_timeout_ms: 1_000,
});

class Boom extends Error {
  constructor() {
    super('downstream boom');
  }
}

test('starts closed and admits calls', () => {
  const snap = initBreaker('provider');
  assert.equal(snap.state, 'closed');
  assert.equal(admit(snap, CFG, 0).admitted, true);
});

test('opens exactly at the failure threshold', () => {
  let snap = initBreaker('provider');
  snap = recordFailure(snap, CFG, 1_000, 'f1');
  assert.equal(snap.state, 'closed');
  snap = recordFailure(snap, CFG, 1_100, 'f2');
  assert.equal(snap.state, 'closed');
  snap = recordFailure(snap, CFG, 1_200, 'f3');
  assert.equal(snap.state, 'open');
  assert.equal(snap.opened_at, 1_200);
});

test('failures outside the rolling window do not accumulate', () => {
  let snap = initBreaker('provider');
  snap = recordFailure(snap, CFG, 0, 'f1');
  snap = recordFailure(snap, CFG, 1_000, 'f2');
  // 20s later both earlier failures have aged out of the 10s window.
  snap = recordFailure(snap, CFG, 21_000, 'f3');
  assert.equal(snap.state, 'closed');
  assert.deepEqual([...snap.failure_times], [21_000]);
});

test('rejects fast while open WITHOUT calling downstream', async () => {
  const clock = manualClock(0);
  const breaker = createBreaker('provider', CFG, { clock: clock.now, timer: neverTimer });
  let downstreamCalls = 0;
  const failing = async (): Promise<string> => {
    downstreamCalls += 1;
    throw new Boom();
  };

  for (let i = 0; i < CFG.failure_threshold; i += 1) {
    await assert.rejects(breaker.exec(failing), Boom);
  }
  assert.equal(breaker.snapshot().state, 'open');
  assert.equal(downstreamCalls, 3);

  // Three more attempts while open: rejected without touching downstream.
  for (let i = 0; i < 3; i += 1) {
    await assert.rejects(breaker.exec(failing), (err: unknown) => {
      assert.ok(isCircuitOpenError(err), 'expected CircuitOpenError');
      assert.equal(err.retry_after_ms, CFG.cooldown_ms);
      return true;
    });
  }
  assert.equal(downstreamCalls, 3, 'downstream must not be called while the circuit is open');
  assert.equal(breaker.snapshot().total_rejected, 3);
});

test('transitions to half_open after the cooldown elapses', async () => {
  const clock = manualClock(0);
  const breaker = createBreaker('provider', CFG, { clock: clock.now, timer: neverTimer });
  const failing = async (): Promise<never> => {
    throw new Boom();
  };
  for (let i = 0; i < CFG.failure_threshold; i += 1) {
    await assert.rejects(breaker.exec(failing), Boom);
  }
  assert.equal(breaker.snapshot().state, 'open');

  clock.advance(CFG.cooldown_ms - 1);
  await assert.rejects(breaker.exec(failing), (err: unknown) => isCircuitOpenError(err));
  assert.equal(breaker.snapshot().state, 'open');

  clock.advance(1);
  let probeCalls = 0;
  const okFn = async (): Promise<string> => {
    probeCalls += 1;
    return 'ok';
  };
  assert.equal(await breaker.exec(okFn), 'ok');
  assert.equal(probeCalls, 1, 'trial call must reach downstream');
  assert.equal(breaker.snapshot().state, 'half_open');
  assert.equal(breaker.snapshot().half_open_successes, 1);
});

test('one failure in half_open re-opens and restarts the cooldown', () => {
  let snap = initBreaker('provider');
  snap = recordFailure(snap, CFG, 0, 'f1');
  snap = recordFailure(snap, CFG, 10, 'f2');
  snap = recordFailure(snap, CFG, 20, 'f3');
  assert.equal(snap.state, 'open');

  const decision = admit(snap, CFG, 20 + CFG.cooldown_ms);
  assert.equal(decision.admitted, true);
  assert.equal(decision.snapshot.state, 'half_open');

  const reopened = recordFailure(decision.snapshot, CFG, 20 + CFG.cooldown_ms + 5, 'trial failed');
  assert.equal(reopened.state, 'open');
  assert.equal(reopened.opened_at, 20 + CFG.cooldown_ms + 5);
  assert.match(reopened.last_reason ?? '', /re-opened by half-open failure/);
});

test('half_open rejects a second concurrent trial beyond capacity', () => {
  let snap = initBreaker('provider');
  snap = recordFailure(snap, CFG, 0, 'f1');
  snap = recordFailure(snap, CFG, 1, 'f2');
  snap = recordFailure(snap, CFG, 2, 'f3');
  const first = admit(snap, CFG, CFG.cooldown_ms + 2);
  assert.equal(first.admitted, true);
  const second = admit(first.snapshot, CFG, CFG.cooldown_ms + 3);
  assert.equal(second.admitted, false);
  assert.match(second.reason, /trial capacity 1 in use/);
});

test('N successes in half_open close the breaker', () => {
  let snap = initBreaker('provider');
  snap = recordFailure(snap, CFG, 0, 'f1');
  snap = recordFailure(snap, CFG, 1, 'f2');
  snap = recordFailure(snap, CFG, 2, 'f3');
  snap = admit(snap, CFG, CFG.cooldown_ms + 2).snapshot;
  assert.equal(snap.state, 'half_open');

  snap = recordSuccess(snap, CFG, CFG.cooldown_ms + 10);
  assert.equal(snap.state, 'half_open', 'one success is not enough with success_threshold 2');

  snap = admit(snap, CFG, CFG.cooldown_ms + 20).snapshot;
  snap = recordSuccess(snap, CFG, CFG.cooldown_ms + 30);
  assert.equal(snap.state, 'closed');
  assert.deepEqual([...snap.failure_times], []);
  assert.equal(snap.opened_at, null);
});

test('a timed-out call counts as a failure and can open the breaker', async () => {
  const clock = manualClock(0);
  // immediateTimer makes every call exceed call_timeout_ms instantly: no real sleep.
  const breaker = createBreaker('provider', CFG, { clock: clock.now, timer: immediateTimer });
  const hanging = async (): Promise<string> => hang<string>();

  for (let i = 0; i < CFG.failure_threshold; i += 1) {
    await assert.rejects(breaker.exec(hanging), { name: 'TimeoutError' });
  }
  const snap = breaker.snapshot();
  assert.equal(snap.state, 'open');
  assert.match(snap.last_reason ?? '', /timeout after 1000ms/);
});

test('a success in closed state prunes aged failures and keeps the breaker closed', () => {
  let snap = initBreaker('provider');
  snap = recordFailure(snap, CFG, 0, 'f1');
  snap = recordFailure(snap, CFG, 100, 'f2');
  snap = recordSuccess(snap, CFG, 20_000);
  assert.equal(snap.state, 'closed');
  assert.deepEqual([...snap.failure_times], [], 'failures older than the window are dropped');
});

test('trip() forces open and reset() returns to a clean closed state', () => {
  const clock = manualClock(5_000);
  const breaker = createBreaker('provider', DEFAULT_BREAKER_CONFIG, {
    clock: clock.now,
    timer: neverTimer,
  });
  breaker.trip('supervisor escalation');
  assert.equal(breaker.snapshot().state, 'open');
  assert.equal(breaker.snapshot().opened_at, 5_000);
  breaker.reset();
  assert.equal(breaker.snapshot().state, 'closed');
  assert.equal(breaker.snapshot().total_rejected, 0);
});

test('snapshots are frozen so callers cannot mutate breaker state', () => {
  const snap = initBreaker('provider');
  assert.throws(() => {
    (snap as { state: string }).state = 'open';
  }, TypeError);
});
