/**
 * Rate-limit POLICY and its wiring into the dispatch path.
 * Owner: Team E (E5 + E6).
 *
 * The classification tests fix the two judgement calls in `rate-policy.ts` in
 * place. The integration tests prove the limiter is actually consulted — a
 * dependency that is declared but never called is worse than an absent one,
 * because it looks finished.
 *
 * The most important test in this file is the anti-oracle one at the bottom.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { handleUpdate } from './dispatcher.ts';
import { route } from './router.ts';
import { COMMAND_SPECS } from './command-parser.ts';
import { UNAUTHORIZED_MESSAGE } from './auth.ts';
import { escapeMarkdownV2 } from './formatter.ts';
import { RATE_LIMIT_CALLBACK_MESSAGE, classifyRateClass, rateLimitedMessage } from './rate-policy.ts';
import type { RateClass } from './rate-limit.ts';
import { TEST_OPERATOR, callbackUpdate, createHarness, manualClock, messageUpdate } from './test-doubles.ts';

const STRANGER = 999888777;

function classOf(text: string): RateClass {
  return classifyRateClass(route(text).parse);
}

/** A syntactically valid invocation of each declared command. */
function invocationFor(spec: (typeof COMMAND_SPECS)[number]): string {
  if (spec.kind === 'goal') return `/${spec.name} do a small thing`;
  if (spec.kind === 'id') return `/${spec.name} task-0001`;
  if (spec.kind === 'reject') return `/${spec.name} task-0001 wrong tone`;
  return `/${spec.name}`;
}

// ---------------------------------------------------------------------------
// Classification. Exhaustive over the declared command surface, so a command
// added later cannot slip through unclassified.
// ---------------------------------------------------------------------------

test('every declared command is classified, and only the stop command is unrefusable', () => {
  const safety: string[] = [];
  for (const spec of COMMAND_SPECS) {
    const cls = classOf(invocationFor(spec));
    assert.ok(['safety', 'readonly', 'standard'].includes(cls), `/${spec.name} produced ${cls}`);
    if (cls === 'safety') safety.push(spec.name);
  }
  assert.deepEqual(safety, ['emergency-stop'], 'the set of unrefusable commands changed');
  assert.ok(COMMAND_SPECS.length >= 15, 'the command surface shrank; this sweep may be vacuous');
});

test('every spelling of the stop command is unrefusable', () => {
  for (const text of ['/emergency-stop', '/emergency_stop', '/stop', '/emergency-stop now please']) {
    assert.equal(classOf(text), 'safety', `${text} can be throttled`);
  }
});

test('reports and local answers are read-only; /task <id> is a report too', () => {
  for (const text of ['/status', '/health', '/agents', '/tasks', '/cost', '/backups', '/updates', '/help', '/start']) {
    assert.equal(classOf(text), 'readonly', `${text} is rationed with task creation`);
  }
  assert.equal(classOf('/task task-0001'), 'readonly');
});

test('anything that changes or spends something is standard', () => {
  for (const text of [
    '/research find two suppliers',
    '/email draft a reply',
    '/automate connect the intake form',
    '/cancel task-0001',
    '/approve task-0001 ' + 'A'.repeat(43),
    '/reject task-0001 wrong tone',
    '/resume',
  ]) {
    assert.equal(classOf(text), 'standard', `${text} escaped the task budget`);
  }
});

test('/resume is standard, not read-only — it un-stops the org', () => {
  assert.equal(classOf('/resume'), 'standard');
  assert.notEqual(classOf('/resume'), classOf('/status'));
});

test('unparseable input and free text fall to standard, the fail-closed direction', () => {
  for (const text of ['', 'just some chatter', '/nosuchcommand', '/research', '/cancel ../../etc/passwd']) {
    assert.equal(classOf(text), 'standard', `"${text}" was cheaper to send than real work`);
  }
});

test('the operator-facing notice names the escape hatches and carries the wait', () => {
  const message = rateLimitedMessage(42);
  assert.match(message, /42s/);
  assert.match(message, /\/status/);
  assert.match(message, /\/emergency-stop/);
  assert.ok(RATE_LIMIT_CALLBACK_MESSAGE.length <= 200, 'Telegram truncates a callback answer at 200 chars');
});

// ---------------------------------------------------------------------------
// The limiter is actually consulted on the wired path.
// ---------------------------------------------------------------------------

const TIGHT_RATE = {
  standard: { burst: 2, refillIntervalMs: 10_000 },
  readonly: { burst: 4, refillIntervalMs: 10_000 },
  notice: { burst: 1, refillIntervalMs: 60_000 },
} as const;

function tightHarness() {
  const clock = manualClock(0);
  const harness = createHarness({ rateLimit: TIGHT_RATE, rateClock: clock.now });
  return { clock, harness };
}

async function send(harness: ReturnType<typeof createHarness>, id: number, text: string, fromId?: number) {
  return handleUpdate(messageUpdate({ updateId: id, text, fromId, chatId: fromId }), harness.deps);
}

test('an operator over the task budget is refused before the task service is reached', async () => {
  const { harness } = tightHarness();

  for (let index = 1; index <= 2; index += 1) {
    const ok = await send(harness, index, `/research topic ${index}`);
    assert.equal(ok.kind, 'submitted', 'the budget is too tight for the allowed case');
  }
  const refused = await send(harness, 99, '/research one too many');

  assert.deepEqual(refused, { kind: 'rate_limited', rateClass: 'standard', notified: true });
  assert.equal(harness.tasks.submissions().length, 2, 'a rate-limited task still reached the task service');
});

test('the operator is told once, then goes quiet — the reply is not an amplifier', async () => {
  const { harness } = tightHarness();
  for (let index = 1; index <= 2; index += 1) await send(harness, index, `/research topic ${index}`);
  harness.transport.reset();

  const outcomes = [];
  for (let index = 100; index < 150; index += 1) {
    outcomes.push(await send(harness, index, '/research flood'));
  }

  assert.equal(outcomes.every((o) => o.kind === 'rate_limited'), true);
  assert.equal(
    harness.transport.texts().length,
    1,
    `50 refused messages produced ${harness.transport.texts().length} outbound replies`,
  );
  assert.match(harness.transport.texts()[0], /Too many requests/);
  assert.equal(
    outcomes.filter((o) => o.kind === 'rate_limited' && o.notified).length,
    1,
    'the silent refusals are not distinguishable in the outcome',
  );
});

test('a silent refusal is still recorded, so the silence is observable in the log', async () => {
  const { harness } = tightHarness();
  for (let index = 1; index <= 2; index += 1) await send(harness, index, `/research topic ${index}`);
  for (let index = 100; index < 105; index += 1) await send(harness, index, '/research flood');

  const limited = harness.logs().filter((entry) => entry.event === 'rate_limited');
  assert.equal(limited.length, 5);
  assert.equal(limited.filter((entry) => entry.detail === 'standard:silent').length, 4);
});

test('read-only commands survive an exhausted task budget', async () => {
  const { harness } = tightHarness();
  for (let index = 1; index <= 2; index += 1) await send(harness, index, `/research topic ${index}`);
  assert.equal((await send(harness, 50, '/research blocked')).kind, 'rate_limited');

  const status = await send(harness, 51, '/status');
  assert.deepEqual(status, { kind: 'reported', report: 'status' });
  const health = await send(harness, 52, '/health');
  assert.deepEqual(health, { kind: 'reported', report: 'health' });
});

test('/emergency-stop reaches the task service with every budget exhausted', async () => {
  const { harness } = tightHarness();
  for (let index = 1; index <= 2; index += 1) await send(harness, index, `/research topic ${index}`);
  for (let index = 10; index < 20; index += 1) await send(harness, index, `/status ${index}`);
  assert.equal((await send(harness, 30, '/research blocked')).kind, 'rate_limited');
  assert.equal((await send(harness, 31, '/tasks')).kind, 'rate_limited', 'setup did not exhaust reads');

  for (let index = 200; index < 210; index += 1) {
    const outcome = await send(harness, index, '/emergency-stop');
    assert.deepEqual(
      outcome,
      { kind: 'controlled', control: 'emergency-stop' },
      'the stop command was throttled',
    );
  }
  assert.equal(harness.tasks.controls().filter((c) => c.kind === 'emergency-stop').length, 10);
});

test('the budget recovers on the injected clock, with no real waiting', async () => {
  const { clock, harness } = tightHarness();
  for (let index = 1; index <= 2; index += 1) await send(harness, index, `/research topic ${index}`);
  assert.equal((await send(harness, 50, '/research blocked')).kind, 'rate_limited');

  clock.advance(10_000);
  assert.equal((await send(harness, 51, '/research allowed again')).kind, 'submitted');
});

test('a Telegram retry of an already-handled update does not spend budget', async () => {
  const { harness } = tightHarness();
  const update = messageUpdate({ updateId: 7, text: '/research once' });

  assert.equal((await handleUpdate(update, harness.deps)).kind, 'submitted');
  for (let index = 0; index < 20; index += 1) {
    assert.deepEqual(await handleUpdate(update, harness.deps), { kind: 'ignored', reason: 'duplicate' });
  }
  // One request spent, so one of the two remains.
  assert.equal((await send(harness, 8, '/research twice')).kind, 'submitted');
});

test('inline button presses spend the task budget and are refused when it is gone', async () => {
  const { harness } = tightHarness();
  for (let index = 1; index <= 2; index += 1) await send(harness, index, `/research topic ${index}`);
  harness.transport.reset();

  const outcome = await handleUpdate(
    callbackUpdate({ updateId: 60, queryId: 'q-over', data: '1|a|' + 'A'.repeat(43) }),
    harness.deps,
  );
  assert.deepEqual(outcome, { kind: 'rate_limited', rateClass: 'standard', notified: true });

  const answers = harness.transport.calls().filter((c) => c.method === 'answerCallbackQuery');
  assert.equal(answers.length, 1);
  assert.equal(harness.tasks.controls().length, 0, 'a rate-limited button reached the control surface');
});

// ---------------------------------------------------------------------------
// THE ANTI-ORACLE TEST.
//
// An unknown sender must not be able to tell "you are throttled" apart from
// "you are not on the allowlist". If they can, flooding the bot becomes an id
// oracle: the attacker learns which of their candidate ids is recognised, which
// is the first step of every other attack on this channel.
// ---------------------------------------------------------------------------

test('a flooding unknown sender gets byte-identical output to a single unknown sender', async () => {
  // Control: one message from a stranger who is nowhere near any budget.
  const control = createHarness({ rateLimit: TIGHT_RATE, rateClock: manualClock(0).now });
  await send(control, 1, '/status', STRANGER);

  // Variant: the same stranger, flooding far past every configured budget.
  const variant = createHarness({ rateLimit: TIGHT_RATE, rateClock: manualClock(0).now });
  const outcomes = [];
  for (let index = 1; index <= 300; index += 1) {
    outcomes.push(await send(variant, index, '/status', STRANGER));
  }

  assert.deepEqual(
    variant.transport.calls(),
    control.transport.calls(),
    'AN ORACLE EXISTS: a throttled unknown sender is distinguishable from an untouched one',
  );
  assert.deepEqual(variant.transport.texts(), [escapeMarkdownV2(UNAUTHORIZED_MESSAGE)]);
  assert.equal(
    outcomes.every((o) => o.kind === 'unauthorized'),
    true,
    'a stranger received a rate_limited outcome, which is not the fixed refusal',
  );
});

test('no unknown sender ever sees the slow-down text, in any form', async () => {
  const { harness } = tightHarness();
  for (let index = 1; index <= 200; index += 1) await send(harness, index, '/research flood', STRANGER);

  for (const text of harness.transport.texts()) {
    const unescaped = text.replace(/\\(.)/gu, '$1');
    assert.equal(unescaped, UNAUTHORIZED_MESSAGE, `a stranger was told something else: ${unescaped}`);
  }
  assert.equal(harness.tasks.submissions().length, 0);
});

test('the two refusals are checked for real: an ALLOWLISTED flood does differ', () => {
  // Positive control for the two tests above. If the throttle notice and the
  // unauthorized refusal were the same string, those tests would pass for the
  // wrong reason and prove nothing.
  assert.notEqual(rateLimitedMessage(10), UNAUTHORIZED_MESSAGE);
  assert.notEqual(RATE_LIMIT_CALLBACK_MESSAGE, UNAUTHORIZED_MESSAGE);
});

test('an unknown sender never occupies a slot in the bounded limiter', async () => {
  const { harness } = tightHarness();
  for (let index = 1; index <= 500; index += 1) {
    await send(harness, index, '/status', 900_000_000 + index);
  }
  assert.equal(
    harness.rateLimiter.tracked(),
    0,
    'unknown senders take limiter slots; an attacker can churn the map',
  );
});

test('an unknown-sender flood cannot evict the real operator and reset their budget', async () => {
  const clock = manualClock(0);
  // A bound of 2 means that if a single stranger were admitted to the map, a
  // flood of 500 of them would certainly push the operator out.
  const harness = createHarness({
    rateLimit: { ...TIGHT_RATE, maxTrackedSenders: 2 },
    rateClock: clock.now,
  });

  for (let index = 1; index <= 2; index += 1) await send(harness, index, `/research topic ${index}`);
  assert.equal((await send(harness, 50, '/research blocked')).kind, 'rate_limited');

  for (let index = 1_000; index < 1_500; index += 1) {
    await send(harness, index, '/research churn', 900_000_000 + index);
  }

  const stillBlocked = await send(harness, 60, '/research blocked again');
  assert.equal(
    stillBlocked.kind,
    'rate_limited',
    "a flood of unknown ids evicted the operator's bucket and handed them a fresh budget",
  );
  assert.equal(harness.rateLimiter.isTracked(TEST_OPERATOR), true);
});
