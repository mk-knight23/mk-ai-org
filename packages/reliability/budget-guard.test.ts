import test from 'node:test';
import assert from 'node:assert/strict';

import { BUDGET } from '../contracts/budget.ts';
import type { BudgetState } from '../contracts/budget.ts';
import {
  ACTION_HISTORY_WINDOW,
  actionFingerprint,
  evaluateBudget,
  evaluateLoop,
  initLoopState,
  MAX_REPEATED_FAILING_ACTIONS,
  readOnlyRequest,
  recordAction,
  repeatedFailureStreak,
} from './budget-guard.ts';
import type { BudgetRequest, JobKind } from './budget-guard.ts';

function state(over: Partial<BudgetState> = {}): BudgetState {
  return Object.freeze({
    month_spent_usd: 0,
    day_spent_usd: 0,
    running_expensive_jobs: 0,
    emergency_stopped: false,
    ...over,
  });
}

function request(over: Partial<BudgetRequest> = {}): BudgetRequest {
  return Object.freeze({
    kind: 'routine' as JobKind,
    estimated_usd: 0.01,
    premium_requested: false,
    premium_enabled: false,
    iterations: 1,
    execution_seconds: 30,
    context_tokens: 5_000,
    ...over,
  });
}

test('an ordinary routine task inside every limit is allowed', () => {
  const v = evaluateBudget(state(), request());
  assert.equal(v.decision, 'allow');
  assert.match(v.reason, /within limits/);
});

test('the MONTHLY hard stop BLOCKS rather than warns', () => {
  const v = evaluateBudget(
    state({ month_spent_usd: BUDGET.MONTHLY_HARD_STOP_USD }),
    request(),
  );
  assert.equal(v.decision, 'block');
  assert.match(v.reason, /monthly hard stop reached/);
  assert.match(v.reason, new RegExp(`\\$${BUDGET.MONTHLY_HARD_STOP_USD} cap`));
});

test('a job that would cross the hard stop is blocked before it runs', () => {
  const v = evaluateBudget(
    state({ month_spent_usd: BUDGET.MONTHLY_HARD_STOP_USD - 0.1 }),
    request({ kind: 'heavy', estimated_usd: 0.5 }),
  );
  assert.equal(v.decision, 'block');
  assert.match(v.reason, /would breach the monthly hard stop/);
});

test('the hard stop still permits read-only status reads', () => {
  const stopped = state({
    month_spent_usd: BUDGET.MONTHLY_HARD_STOP_USD + 5,
    emergency_stopped: true,
  });
  const blocked = evaluateBudget(stopped, request());
  assert.equal(blocked.decision, 'block');

  const read = evaluateBudget(stopped, readOnlyRequest());
  assert.equal(read.decision, 'allow');
  assert.match(read.reason, /read-only status request/);
});

test('emergency stop blocks new spending work', () => {
  const v = evaluateBudget(state({ emergency_stopped: true }), request());
  assert.equal(v.decision, 'block');
  assert.match(v.reason, /emergency stop is engaged/);
});

test('premium is refused by default and allowed only when explicitly enabled', () => {
  assert.equal(BUDGET.PREMIUM_ENABLED_BY_DEFAULT, false);

  const refused = evaluateBudget(state(), request({ premium_requested: true }));
  assert.equal(refused.decision, 'block');
  assert.match(refused.reason, /premium model tier is disabled by default/);

  const allowed = evaluateBudget(
    state(),
    request({ premium_requested: true, premium_enabled: true }),
  );
  assert.equal(allowed.decision, 'allow');
});

test('iteration, execution-time and context caps each block', () => {
  const iter = evaluateBudget(state(), request({ iterations: BUDGET.MAX_AGENT_ITERATIONS + 1 }));
  assert.equal(iter.decision, 'block');
  assert.match(iter.reason, /iteration cap exceeded: 9 > 8/);

  const secs = evaluateBudget(
    state(),
    request({ execution_seconds: BUDGET.MAX_EXECUTION_SECONDS + 1 }),
  );
  assert.equal(secs.decision, 'block');
  assert.match(secs.reason, /execution time cap exceeded/);

  const tokens = evaluateBudget(
    state(),
    request({ context_tokens: BUDGET.MAX_CONTEXT_TOKENS_PER_TASK + 1 }),
  );
  assert.equal(tokens.decision, 'block');
  assert.match(tokens.reason, /context cap exceeded/);

  // Exactly at each cap is still allowed.
  assert.equal(
    evaluateBudget(
      state(),
      request({
        iterations: BUDGET.MAX_AGENT_ITERATIONS,
        execution_seconds: BUDGET.MAX_EXECUTION_SECONDS,
        context_tokens: BUDGET.MAX_CONTEXT_TOKENS_PER_TASK,
      }),
    ).decision,
    'allow',
  );
});

test('concurrent expensive job cap blocks a second heavy job but not a routine one', () => {
  const busy = state({ running_expensive_jobs: BUDGET.MAX_CONCURRENT_EXPENSIVE_JOBS });
  const heavy = evaluateBudget(busy, request({ kind: 'heavy', estimated_usd: 0.4 }));
  assert.equal(heavy.decision, 'block');
  assert.match(heavy.reason, /concurrency cap reached/);

  const routine = evaluateBudget(busy, request());
  assert.equal(routine.decision, 'allow');
});

test('per-task target overruns warn rather than block', () => {
  const routine = evaluateBudget(
    state(),
    request({ estimated_usd: BUDGET.ROUTINE_TASK_TARGET_USD + 0.01 }),
  );
  assert.equal(routine.decision, 'warn');
  assert.match(routine.reason, /exceeds the routine per-task target of \$0.05/);

  const heavy = evaluateBudget(
    state(),
    request({ kind: 'heavy', estimated_usd: BUDGET.HEAVY_TASK_TARGET_USD + 0.01 }),
  );
  assert.equal(heavy.decision, 'warn');
  assert.match(heavy.reason, /heavy per-task target of \$0.5/);
});

test('monthly and daily warning thresholds warn', () => {
  const monthly = evaluateBudget(
    state({ month_spent_usd: BUDGET.MONTHLY_WARNING_USD }),
    request({ estimated_usd: 0.02 }),
  );
  assert.equal(monthly.decision, 'warn');
  assert.match(monthly.reason, /monthly warning threshold crossed/);

  const daily = evaluateBudget(
    state({ day_spent_usd: BUDGET.DAILY_WARNING_USD }),
    request({ estimated_usd: 0.02 }),
  );
  assert.equal(daily.decision, 'warn');
  assert.match(daily.reason, /daily warning threshold crossed/);
});

test('blocking conditions are evaluated before warning conditions', () => {
  // Over the per-task target (warn) AND premium without permission (block).
  const v = evaluateBudget(
    state(),
    request({ estimated_usd: 5, premium_requested: true }),
  );
  assert.equal(v.decision, 'block');
  assert.match(v.reason, /premium/);
});

test('verdicts are frozen', () => {
  const v = evaluateBudget(state(), request());
  assert.throws(() => {
    (v as { decision: string }).decision = 'allow';
  }, TypeError);
});

/* ---------------- loop detection ---------------- */

test('a runaway loop repeating the same failing action is quarantined, not retried', () => {
  const fp = actionFingerprint('http_post', { url: 'https://example.invalid/hook', retry: true });
  let loop = initLoopState('task-42');

  for (let i = 0; i < MAX_REPEATED_FAILING_ACTIONS - 1; i += 1) {
    loop = recordAction(loop, fp, 'fail');
    assert.equal(evaluateLoop(loop).quarantine, false, `not yet at ${i + 1} failures`);
  }

  loop = recordAction(loop, fp, 'fail');
  const verdict = evaluateLoop(loop);
  assert.equal(verdict.quarantine, true);
  assert.equal(verdict.next_state, 'quarantined');
  assert.equal(verdict.streak, MAX_REPEATED_FAILING_ACTIONS);
  assert.match(verdict.reason, /runaway loop/);
  assert.match(verdict.reason, /failed 3 times in a row \(limit 3\)/);
});

test('different failing actions are not a loop', () => {
  let loop = initLoopState('task-43');
  loop = recordAction(loop, actionFingerprint('a', {}), 'fail');
  loop = recordAction(loop, actionFingerprint('b', {}), 'fail');
  loop = recordAction(loop, actionFingerprint('c', {}), 'fail');
  const v = evaluateLoop(loop);
  assert.equal(v.quarantine, false);
  assert.equal(v.streak, 1);
});

test('a success breaks the failure streak', () => {
  const fp = actionFingerprint('tool', { a: 1 });
  let loop = initLoopState('task-44');
  loop = recordAction(loop, fp, 'fail');
  loop = recordAction(loop, fp, 'fail');
  loop = recordAction(loop, fp, 'ok');
  assert.equal(repeatedFailureStreak(loop), 0);
  loop = recordAction(loop, fp, 'fail');
  assert.equal(evaluateLoop(loop).quarantine, false);
});

test('exceeding the iteration cap quarantines even without repeats', () => {
  let loop = initLoopState('task-45');
  for (let i = 0; i <= BUDGET.MAX_AGENT_ITERATIONS; i += 1) {
    loop = recordAction(loop, actionFingerprint('step', { i }), 'ok');
  }
  assert.equal(loop.iterations, BUDGET.MAX_AGENT_ITERATIONS + 1);
  const v = evaluateLoop(loop);
  assert.equal(v.quarantine, true);
  assert.equal(v.next_state, 'quarantined');
  assert.match(v.reason, /iteration cap exceeded: 9 > 8/);
});

test('recordAction is immutable and bounds its history', () => {
  const first = initLoopState('task-46');
  const second = recordAction(first, 'fp', 'fail');
  assert.equal(first.iterations, 0, 'the original state is untouched');
  assert.equal(first.history.length, 0);
  assert.equal(second.iterations, 1);
  assert.throws(() => {
    (second as { iterations: number }).iterations = 99;
  }, TypeError);

  let loop = initLoopState('task-47');
  for (let i = 0; i < ACTION_HISTORY_WINDOW + 5; i += 1) {
    loop = recordAction(loop, `fp-${i}`, 'ok');
  }
  assert.equal(loop.history.length, ACTION_HISTORY_WINDOW);
  assert.equal(loop.iterations, ACTION_HISTORY_WINDOW + 5, 'iteration count is not truncated');
});

test('fingerprints are stable across key ordering but differ on values', () => {
  assert.equal(
    actionFingerprint('t', { b: 2, a: 1 }),
    actionFingerprint('t', { a: 1, b: 2 }),
  );
  assert.notEqual(actionFingerprint('t', { a: 1 }), actionFingerprint('t', { a: 2 }));
  assert.notEqual(actionFingerprint('t1', { a: 1 }), actionFingerprint('t2', { a: 1 }));
  assert.equal(actionFingerprint('t', [1, { z: 1, y: 2 }]), actionFingerprint('t', [1, { y: 2, z: 1 }]));
});
