/**
 * The rate-limit primitive: budgets, isolation, the memory bound, and the clock.
 * Owner: Team E (E6).
 *
 * Nothing here sleeps. Every elapsed millisecond comes from `manualClock`, so
 * the suite is deterministic and runs in microseconds.
 *
 * Each guarantee is asserted in BOTH directions — the case that must be allowed
 * next to the case that must be refused. A limiter that refuses everything would
 * pass a one-sided suite, and so would one that refuses nothing.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_MAX_TRACKED_SENDERS,
  DEFAULT_NOTICE_BUCKET,
  DEFAULT_READONLY_BUCKET,
  DEFAULT_STANDARD_BUCKET,
  createRateLimiter,
} from './rate-limit.ts';
import type { RateClass, RateLimiter } from './rate-limit.ts';
import { manualClock } from './test-doubles.ts';

const TIGHT = { burst: 3, refillIntervalMs: 1_000 } as const;

function countAllowed(limiter: RateLimiter, sender: string, cls: RateClass, times: number): number {
  let allowed = 0;
  for (let index = 0; index < times; index += 1) {
    if (limiter.check(sender, cls).allowed) allowed += 1;
  }
  return allowed;
}

// ---------------------------------------------------------------------------
// It actually refuses — and actually allows.
// ---------------------------------------------------------------------------

test('a sender may burst up to its budget and is refused immediately after', () => {
  const clock = manualClock(0);
  const limiter = createRateLimiter({ clock: clock.now, standard: TIGHT });

  for (let index = 1; index <= TIGHT.burst; index += 1) {
    assert.equal(
      limiter.check('op', 'standard').allowed,
      true,
      `request ${index} of the burst was refused; the limit is too tight to be real`,
    );
  }
  const refused = limiter.check('op', 'standard');
  assert.equal(refused.allowed, false, 'THE LIMITER DID NOT REJECT: budget exceeded with no refusal');
});

test('the refusal reports a retry time and the budget returns after exactly that wait', () => {
  const clock = manualClock(0);
  const limiter = createRateLimiter({ clock: clock.now, standard: { burst: 1, refillIntervalMs: 5_000 } });

  assert.equal(limiter.check('op', 'standard').allowed, true);
  const refused = limiter.check('op', 'standard');
  assert.equal(refused.allowed, false);
  if (refused.allowed) return;
  assert.equal(refused.retryAfterSeconds, 5);

  clock.advance(4_999);
  assert.equal(limiter.check('op', 'standard').allowed, false, 'a token appeared before it was due');
  clock.advance(1);
  assert.equal(limiter.check('op', 'standard').allowed, true, 'the budget never came back');
});

test('refilling is capped at the burst size, so idling does not bank credit', () => {
  const clock = manualClock(0);
  const limiter = createRateLimiter({ clock: clock.now, standard: TIGHT });

  clock.advance(60 * 60 * 1_000); // one idle hour
  assert.equal(countAllowed(limiter, 'op', 'standard', 50), TIGHT.burst);
});

test('a sub-interval remainder is carried forward, not discarded on every check', () => {
  // Regression shape: if `lastRefillMs` were set to `now` on every call rather
  // than advanced by whole intervals, elapsed time shorter than one interval
  // would be thrown away on each check and a slow trickle would never refill.
  const clock = manualClock(0);
  const limiter = createRateLimiter({ clock: clock.now, standard: { burst: 1, refillIntervalMs: 1_000 } });

  assert.equal(limiter.check('op', 'standard').allowed, true);
  clock.advance(600);
  assert.equal(limiter.check('op', 'standard').allowed, false);
  clock.advance(600); // 1200ms total: one whole interval has now elapsed
  assert.equal(
    limiter.check('op', 'standard').allowed,
    true,
    'the earlier partial interval was discarded instead of carried',
  );
});

test('a clock that goes backwards restores nothing — it fails closed', () => {
  const clock = manualClock(100_000);
  const limiter = createRateLimiter({ clock: clock.now, standard: { burst: 1, refillIntervalMs: 1_000 } });

  assert.equal(limiter.check('op', 'standard').allowed, true);
  clock.advance(-90_000); // NTP correction, or a rewound test clock
  assert.equal(
    limiter.check('op', 'standard').allowed,
    false,
    'a backwards clock granted credit; a clock adjustment could reset every budget',
  );
});

// ---------------------------------------------------------------------------
// Sender isolation.
// ---------------------------------------------------------------------------

test('one sender exhausting its budget does not consume another sender', () => {
  const clock = manualClock(0);
  const limiter = createRateLimiter({ clock: clock.now, standard: TIGHT });

  assert.equal(countAllowed(limiter, 'noisy', 'standard', 100), TIGHT.burst);
  assert.equal(limiter.check('noisy', 'standard').allowed, false, 'the noisy sender is not exhausted');

  assert.equal(
    countAllowed(limiter, 'quiet', 'standard', TIGHT.burst),
    TIGHT.burst,
    "a burst from one operator consumed another operator's budget",
  );
});

test('budgets are per class as well as per sender', () => {
  const clock = manualClock(0);
  const limiter = createRateLimiter({
    clock: clock.now,
    standard: { burst: 1, refillIntervalMs: 60_000 },
    readonly: { burst: 4, refillIntervalMs: 60_000 },
  });

  assert.equal(countAllowed(limiter, 'op', 'standard', 10), 1);
  assert.equal(
    countAllowed(limiter, 'op', 'readonly', 10),
    4,
    'exhausting the task budget also silenced read-only commands',
  );
});

// ---------------------------------------------------------------------------
// /emergency-stop is unrefusable.
// ---------------------------------------------------------------------------

test('safety traffic is never refused, at the tightest budget configurable', () => {
  const clock = manualClock(0);
  const limiter = createRateLimiter({
    clock: clock.now,
    standard: { burst: 1, refillIntervalMs: 3_600_000 },
    readonly: { burst: 1, refillIntervalMs: 3_600_000 },
    notice: { burst: 1, refillIntervalMs: 3_600_000 },
  });

  // Drain everything that can be drained.
  countAllowed(limiter, 'op', 'standard', 20);
  countAllowed(limiter, 'op', 'readonly', 20);
  assert.equal(limiter.check('op', 'standard').allowed, false, 'the setup did not exhaust the operator');

  assert.equal(
    countAllowed(limiter, 'op', 'safety', 1_000),
    1_000,
    'the stop command was throttled — a rate limit became an availability failure of the one control that matters',
  );
});

test('safety traffic allocates no state, so it cannot evict another sender', () => {
  const clock = manualClock(0);
  const limiter = createRateLimiter({ clock: clock.now, maxTrackedSenders: 2 });

  countAllowed(limiter, 'flooder', 'safety', 10_000);
  assert.equal(limiter.tracked(), 0, 'safety traffic took slots in the bounded map');
  assert.equal(limiter.isTracked('flooder'), false);
});

// ---------------------------------------------------------------------------
// The memory bound. This is the attacker-influenced input, so it gets the most.
// ---------------------------------------------------------------------------

test('the bound is not vacuous: below capacity nothing is evicted', () => {
  const clock = manualClock(0);
  const limiter = createRateLimiter({ clock: clock.now, maxTrackedSenders: 50 });

  for (let index = 0; index < 50; index += 1) limiter.check(`sender-${index}`, 'standard');
  assert.equal(limiter.tracked(), 50);
  assert.equal(limiter.isTracked('sender-0'), true, 'a sender was evicted while there was room');
});

test('the sender map never exceeds its bound, however many distinct ids arrive', () => {
  const clock = manualClock(0);
  const bound = 64;
  const limiter = createRateLimiter({ clock: clock.now, maxTrackedSenders: bound });

  // 100x the bound, each id used once: the memory-exhaustion shape.
  for (let index = 0; index < bound * 100; index += 1) {
    limiter.check(`attacker-${index}`, 'standard');
    assert.ok(
      limiter.tracked() <= bound,
      `THE BOUND DID NOT HOLD: ${limiter.tracked()} senders retained with a bound of ${bound}`,
    );
  }
  assert.equal(limiter.tracked(), bound, 'the map should be exactly full, not merely bounded');
});

test('eviction removes the least recently used sender first', () => {
  const clock = manualClock(0);
  const limiter = createRateLimiter({ clock: clock.now, maxTrackedSenders: 3 });

  for (const id of ['a', 'b', 'c']) limiter.check(id, 'standard');
  assert.equal(limiter.tracked(), 3);

  limiter.check('d', 'standard');
  assert.equal(limiter.isTracked('a'), false, 'the oldest sender survived while a newer one was dropped');
  for (const id of ['b', 'c', 'd']) {
    assert.equal(limiter.isTracked(id), true, `${id} was evicted out of order`);
  }
});

test('an active sender is kept alive by use and outlives an idle one', () => {
  const clock = manualClock(0);
  const limiter = createRateLimiter({ clock: clock.now, maxTrackedSenders: 3 });

  for (const id of ['a', 'b', 'c']) limiter.check(id, 'standard');
  limiter.check('a', 'standard'); // 'a' is now most recently used; 'b' is oldest
  limiter.check('d', 'standard');

  assert.equal(limiter.isTracked('a'), true, 'a recently active sender was evicted');
  assert.equal(limiter.isTracked('b'), false, 'the idle sender should have gone first');
});

test('an evicted sender returns with a fresh budget — the documented caveat', () => {
  // This is why `dispatcher.ts` only ever reaches the limiter for an already
  // allowlisted id. If arbitrary inbound ids could take slots, this behaviour
  // would be an attack: flood random ids, evict the operator, reset their budget.
  const clock = manualClock(0);
  const limiter = createRateLimiter({ clock: clock.now, maxTrackedSenders: 1, standard: TIGHT });

  assert.equal(countAllowed(limiter, 'victim', 'standard', 10), TIGHT.burst);
  assert.equal(limiter.check('victim', 'standard').allowed, false);

  limiter.check('evictor', 'standard'); // pushes 'victim' out
  assert.equal(limiter.isTracked('victim'), false);
  assert.equal(
    limiter.check('victim', 'standard').allowed,
    true,
    'the caveat this comment documents no longer holds; re-read the ordering argument in dispatcher.ts',
  );
});

// ---------------------------------------------------------------------------
// The notice budget: the refusal must not become an amplifier.
// ---------------------------------------------------------------------------

test('the slow-down notice is offered once per notice window, then suppressed', () => {
  const clock = manualClock(0);
  const limiter = createRateLimiter({
    clock: clock.now,
    standard: { burst: 1, refillIntervalMs: 10_000 },
    notice: { burst: 1, refillIntervalMs: 60_000 },
  });

  assert.equal(limiter.check('op', 'standard').allowed, true);

  const notices: boolean[] = [];
  for (let index = 0; index < 200; index += 1) {
    const decision = limiter.check('op', 'standard');
    assert.equal(decision.allowed, false);
    if (!decision.allowed) notices.push(decision.notify);
  }

  assert.equal(
    notices.filter(Boolean).length,
    1,
    `THE LIMITER IS AN AMPLIFIER: ${notices.filter(Boolean).length} outbound notices for 200 refused messages`,
  );
  assert.equal(notices[0], true, 'the operator was never told why they went quiet');
});

test('the notice budget returns after its own window, so a later trip is explained', () => {
  const clock = manualClock(0);
  const limiter = createRateLimiter({
    clock: clock.now,
    standard: { burst: 1, refillIntervalMs: 10_000 },
    notice: { burst: 1, refillIntervalMs: 60_000 },
  });

  limiter.check('op', 'standard');
  const first = limiter.check('op', 'standard');
  assert.equal(first.allowed === false && first.notify, true);

  clock.advance(60_000);
  // The standard bucket refilled too. Drain it with EXACTLY its burst, because a
  // refusal during setup would spend the very notice this test is looking for.
  assert.equal(limiter.check('op', 'standard').allowed, true, 'setup did not refill as expected');
  const later = limiter.check('op', 'standard');
  assert.equal(
    later.allowed === false && later.notify,
    true,
    'a second, much later throttle left the operator with no explanation at all',
  );
});

test('notice suppression never converts a refusal into an allow', () => {
  const clock = manualClock(0);
  const limiter = createRateLimiter({
    clock: clock.now,
    standard: { burst: 1, refillIntervalMs: 10_000 },
    notice: { burst: 1, refillIntervalMs: 60_000 },
  });

  limiter.check('op', 'standard');
  for (let index = 0; index < 100; index += 1) {
    assert.equal(limiter.check('op', 'standard').allowed, false);
  }
});

// ---------------------------------------------------------------------------
// Configuration is validated loudly. A misconfigured limiter must not
// silently degrade into a no-op.
// ---------------------------------------------------------------------------

test('a nonsensical budget is rejected at construction, not ignored at runtime', () => {
  const clock = manualClock(0);
  const cases: readonly (() => RateLimiter)[] = [
    () => createRateLimiter({ clock: clock.now, standard: { burst: 0, refillIntervalMs: 1_000 } }),
    () => createRateLimiter({ clock: clock.now, standard: { burst: -1, refillIntervalMs: 1_000 } }),
    () => createRateLimiter({ clock: clock.now, standard: { burst: 1.5, refillIntervalMs: 1_000 } }),
    () => createRateLimiter({ clock: clock.now, readonly: { burst: 1, refillIntervalMs: 0 } }),
    () => createRateLimiter({ clock: clock.now, notice: { burst: 1, refillIntervalMs: -5 } }),
    () => createRateLimiter({ clock: clock.now, maxTrackedSenders: 0 }),
    () => createRateLimiter({ clock: clock.now, maxTrackedSenders: 2.5 }),
  ];
  for (const build of cases) assert.throws(build, RangeError);
});

test('a valid configuration does construct — the rejection test is not vacuous', () => {
  const clock = manualClock(0);
  assert.doesNotThrow(() =>
    createRateLimiter({
      clock: clock.now,
      standard: { burst: 1, refillIntervalMs: 1 },
      maxTrackedSenders: 1,
    }),
  );
});

test('the shipped defaults are sized for one human operator, not a service', () => {
  // A person cannot meaningfully issue more than a handful of task commands a
  // minute. If someone raises these to service-scale numbers, this fails and
  // they have to justify it here.
  assert.ok(DEFAULT_STANDARD_BUCKET.burst <= 15, 'the standard burst is service-sized');
  assert.ok(DEFAULT_READONLY_BUCKET.burst >= DEFAULT_STANDARD_BUCKET.burst, 'reads are rationed harder than writes');
  assert.equal(DEFAULT_NOTICE_BUCKET.burst, 1, 'more than one notice per window is an amplifier');
  assert.ok(DEFAULT_NOTICE_BUCKET.refillIntervalMs >= 30_000);
  assert.ok(DEFAULT_MAX_TRACKED_SENDERS >= 100 && DEFAULT_MAX_TRACKED_SENDERS <= 100_000);
});
