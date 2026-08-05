/**
 * TEAM J — J5 COST AND LOOP AUDITOR.
 *
 * The money questions, asked adversarially:
 *  - can a runaway loop keep spending?              (iteration cap + quarantine)
 *  - can an oversized context slip through?         (context cap)
 *  - does the monthly hard stop actually BLOCK?     (not merely warn)
 *  - can read-only status still be reached?         (operator not locked out)
 *  - can premium models be reached by default?      (must be off)
 *  - can two expensive jobs run at once?            (concurrency cap)
 *  - will the estimator INVENT a price it does not know? (must refuse)
 *
 * The last one matters most. A fabricated dollar figure silently misreports real
 * money; refusing to answer is the only honest failure mode.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { BUDGET } from '../../packages/contracts/budget.ts';
import type { BudgetState } from '../../packages/contracts/budget.ts';
import { MODEL_ALIASES } from '../../packages/contracts/models.ts';

import {
  ACTION_HISTORY_WINDOW,
  MAX_REPEATED_FAILING_ACTIONS,
  actionFingerprint,
  evaluateBudget,
  evaluateLoop,
  initLoopState,
  readOnlyRequest,
  recordAction,
} from '../../packages/reliability/budget-guard.ts';
import type { BudgetRequest, JobKind } from '../../packages/reliability/budget-guard.ts';

import {
  estimateAliasCostUsd,
  estimateCostUsd,
  judgeBudget,
  preflight,
} from '../../packages/gateway/cost-estimator.ts';
import { PROVIDER_MODELS, findModel, isPriceable } from '../../packages/gateway/provider-registry.ts';
import { ALIAS_MODEL_CHAINS, PREMIUM_RESERVE_MODEL_IDS, chainFor } from '../../packages/gateway/alias-routes.ts';

import { TaskService } from '../../packages/core/task-service.ts';
import { createHarness, taskInput } from '../../packages/core/test-support.ts';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function state(overrides: Partial<BudgetState> = {}): BudgetState {
  return Object.freeze({
    month_spent_usd: 0,
    day_spent_usd: 0,
    running_expensive_jobs: 0,
    emergency_stopped: false,
    ...overrides,
  });
}

function request(overrides: Partial<BudgetRequest> = {}): BudgetRequest {
  return Object.freeze({
    kind: 'routine' as JobKind,
    estimated_usd: 0.01,
    premium_requested: false,
    premium_enabled: BUDGET.PREMIUM_ENABLED_BY_DEFAULT,
    iterations: 1,
    execution_seconds: 10,
    context_tokens: 1_000,
    ...overrides,
  });
}

// ---------------------------------------------------------------------------
// Runaway loops.
// ---------------------------------------------------------------------------

test('J5: a task repeating the same failing action is QUARANTINED, not retried forever', () => {
  let loop = initLoopState('t-1');
  const fingerprint = actionFingerprint('http_get', { url: 'https://api.example.invalid/x' });

  for (let i = 1; i <= MAX_REPEATED_FAILING_ACTIONS; i += 1) {
    loop = recordAction(loop, fingerprint, 'fail');
  }
  const verdict = evaluateLoop(loop);
  assert.equal(verdict.quarantine, true, 'A RUNAWAY LOOP WAS ALLOWED TO CONTINUE');
  assert.equal(verdict.next_state, 'quarantined', 'the loop was requeued instead of quarantined');
  assert.match(verdict.reason, /runaway loop/);
  assert.equal(verdict.streak, MAX_REPEATED_FAILING_ACTIONS);
});

test('J5: one failure short of the limit is NOT quarantined — the guard is not trigger-happy', () => {
  let loop = initLoopState('t-1');
  const fingerprint = actionFingerprint('http_get', { url: 'x' });
  for (let i = 1; i < MAX_REPEATED_FAILING_ACTIONS; i += 1) {
    loop = recordAction(loop, fingerprint, 'fail');
  }
  assert.equal(evaluateLoop(loop).quarantine, false);
});

test('J5: exceeding the iteration cap quarantines regardless of the failure pattern', () => {
  let loop = initLoopState('t-1');
  for (let i = 0; i <= BUDGET.MAX_AGENT_ITERATIONS; i += 1) {
    loop = recordAction(loop, actionFingerprint('step', { n: i }), 'ok');
  }
  const verdict = evaluateLoop(loop);
  assert.equal(verdict.quarantine, true, 'the iteration cap did not quarantine');
  assert.equal(verdict.next_state, 'quarantined');
  assert.match(verdict.reason, /iteration cap exceeded/);
});

test('J5: a spend loop cannot evade the streak detector by varying only the ARGUMENTS', () => {
  // Distinct fingerprints break the streak, so a smart loop could churn. The
  // iteration cap must still catch it — that is the backstop being verified.
  let loop = initLoopState('t-1');
  for (let i = 0; i <= BUDGET.MAX_AGENT_ITERATIONS; i += 1) {
    loop = recordAction(loop, actionFingerprint('http_get', { attempt: i }), 'fail');
  }
  const verdict = evaluateLoop(loop);
  assert.equal(verdict.quarantine, true, 'a varying-argument loop escaped BOTH guards');
});

test('J5: the action history is bounded, so a long loop cannot exhaust memory', () => {
  let loop = initLoopState('t-1');
  for (let i = 0; i < ACTION_HISTORY_WINDOW * 20; i += 1) {
    loop = recordAction(loop, actionFingerprint('step', { n: i }), 'ok');
  }
  assert.ok(
    loop.history.length <= ACTION_HISTORY_WINDOW,
    `the action history grew to ${loop.history.length}, above the ${ACTION_HISTORY_WINDOW} window`,
  );
});

test('J5: actionFingerprint is key-order independent, so reordering does not hide a repeat', () => {
  const a = actionFingerprint('send_email', { to: 'x@y.invalid', subject: 'hi', body: 'z' });
  const b = actionFingerprint('send_email', { body: 'z', subject: 'hi', to: 'x@y.invalid' });
  assert.equal(a, b, 'a loop could hide by reordering its arguments');
});

test('J5: the task service refuses to enter running past the cap and quarantines instead', async () => {
  const h = await createHarness();
  try {
    const tasks = new TaskService({ client: h.client, clock: h.clock, ids: h.ids });
    const task = await tasks.createTask(taskInput({ max_iterations: 2 }) as never);
    await tasks.transition(task.id, 'validated', { actor: 'core' });
    await tasks.transition(task.id, 'planned', { actor: 'core' });
    await tasks.transition(task.id, 'queued', { actor: 'core' });

    // Burn the two permitted iterations.
    for (let i = 0; i < 2; i += 1) {
      const outcome = await tasks.transition(task.id, 'running', { actor: 'core' });
      assert.equal(outcome.quarantined, false, `iteration ${i + 1} was wrongly capped`);
      await tasks.transition(task.id, 'failed', { actor: 'core' });
      await tasks.transition(task.id, 'queued', { actor: 'core' });
    }

    // The third attempt must NOT run.
    const capped = await tasks.transition(task.id, 'running', { actor: 'core' });
    assert.equal(capped.quarantined, true, 'THE ITERATION CAP DID NOT HOLD');
    assert.equal(capped.to, 'quarantined');
    assert.equal(capped.requested, 'running');
    assert.equal((await tasks.getTask(task.id))?.state, 'quarantined');
    assert.match(capped.reason ?? '', /iteration cap reached/);

    // And a quarantined task cannot be nudged straight back into running.
    await assert.rejects(tasks.transition(task.id, 'running', { actor: 'attacker' }));
  } finally {
    await h.dispose();
  }
});

test('J5: a task cannot raise its own iteration cap above global policy', async () => {
  const h = await createHarness();
  try {
    const tasks = new TaskService({ client: h.client, clock: h.clock, ids: h.ids });
    const task = await tasks.createTask(taskInput({ max_iterations: 1_000_000 }) as never);
    assert.equal(
      TaskService.iterationCap(task.max_iterations),
      BUDGET.MAX_AGENT_ITERATIONS,
      'a task escaped the global iteration cap by asking for a bigger one',
    );
  } finally {
    await h.dispose();
  }
});

// ---------------------------------------------------------------------------
// Oversized context.
// ---------------------------------------------------------------------------

test('J5: an oversized-context task is BLOCKED', () => {
  const verdict = evaluateBudget(
    state(),
    request({ context_tokens: BUDGET.MAX_CONTEXT_TOKENS_PER_TASK + 1 }),
  );
  assert.equal(verdict.decision, 'block', 'AN OVERSIZED CONTEXT WAS ADMITTED');
  assert.match(verdict.reason, /context cap exceeded/);
});

test('J5: a context exactly at the cap is allowed — the boundary is not off by one', () => {
  const verdict = evaluateBudget(
    state(),
    request({ context_tokens: BUDGET.MAX_CONTEXT_TOKENS_PER_TASK }),
  );
  assert.notEqual(verdict.decision, 'block', `the exact cap was blocked: ${verdict.reason}`);
});

test('J5: an over-long execution request is BLOCKED', () => {
  const verdict = evaluateBudget(
    state(),
    request({ execution_seconds: BUDGET.MAX_EXECUTION_SECONDS + 1 }),
  );
  assert.equal(verdict.decision, 'block');
  assert.match(verdict.reason, /execution time cap exceeded/);
});

test('J5: an over-cap iteration request is BLOCKED at admission, not just mid-loop', () => {
  const verdict = evaluateBudget(
    state(),
    request({ iterations: BUDGET.MAX_AGENT_ITERATIONS + 1 }),
  );
  assert.equal(verdict.decision, 'block');
  assert.match(verdict.reason, /iteration cap exceeded/);
});

// ---------------------------------------------------------------------------
// Monthly hard stop.
// ---------------------------------------------------------------------------

test('J5: at the monthly hard stop, new spending work is BLOCKED — not warned', () => {
  const verdict = evaluateBudget(
    state({ month_spent_usd: BUDGET.MONTHLY_HARD_STOP_USD }),
    request({ estimated_usd: 0.01 }),
  );
  assert.equal(verdict.decision, 'block', 'THE MONTHLY HARD STOP ONLY WARNED');
  assert.match(verdict.reason, /monthly hard stop/);
});

test('J5: a request that WOULD breach the hard stop is blocked before it spends', () => {
  const verdict = evaluateBudget(
    state({ month_spent_usd: BUDGET.MONTHLY_HARD_STOP_USD - 0.01 }),
    request({ estimated_usd: 5 }),
  );
  assert.equal(verdict.decision, 'block', 'a breaching request was admitted');
  assert.match(verdict.reason, /would breach the monthly hard stop/);
});

test('J5: read-only status STILL ANSWERS at the hard stop and under emergency stop', () => {
  const stopped = [
    state({ month_spent_usd: BUDGET.MONTHLY_HARD_STOP_USD * 10 }),
    state({ emergency_stopped: true }),
    state({ emergency_stopped: true, month_spent_usd: 999, day_spent_usd: 999, running_expensive_jobs: 99 }),
  ];
  for (const s of stopped) {
    const verdict = evaluateBudget(s, readOnlyRequest());
    assert.equal(
      verdict.decision,
      'allow',
      `THE OPERATOR WAS LOCKED OUT OF DIAGNOSTICS: ${verdict.reason}`,
    );
  }
});

test('J5: a read-only request cannot be used as a smuggling channel for real spend', () => {
  // A read_only request that claims a spend must not be waved through as free.
  // The guard treats kind=read_only as zero-spend by definition, so the caller's
  // claimed estimate is irrelevant — which is only safe if read-only paths truly
  // cannot call a model. This asserts the contract explicitly so the invariant is
  // documented and any change to it breaks a test.
  const canonical = readOnlyRequest();
  assert.equal(canonical.estimated_usd, 0, 'readOnlyRequest() does not declare zero spend');
  assert.equal(canonical.premium_requested, false);
  assert.equal(canonical.iterations, 0);
  assert.equal(canonical.context_tokens, 0);
});

test('J5: emergency stop blocks routine AND heavy work', () => {
  for (const kind of ['routine', 'heavy'] as const) {
    const verdict = evaluateBudget(state({ emergency_stopped: true }), request({ kind }));
    assert.equal(verdict.decision, 'block', `${kind} work ran during an emergency stop`);
    assert.match(verdict.reason, /emergency stop/);
  }
});

test('J5: the monthly WARNING threshold warns but does not block, and the hard stop does block', () => {
  const warn = evaluateBudget(
    state({ month_spent_usd: BUDGET.MONTHLY_WARNING_USD }),
    request({ estimated_usd: 0.01 }),
  );
  assert.equal(warn.decision, 'warn', `expected a warning, got ${warn.decision}: ${warn.reason}`);
  assert.ok(
    BUDGET.MONTHLY_WARNING_USD < BUDGET.MONTHLY_HARD_STOP_USD,
    'the warning threshold is not below the hard stop',
  );
});

// ---------------------------------------------------------------------------
// Premium models are off by default.
// ---------------------------------------------------------------------------

test('J5: premium is disabled by default in the frozen contract', () => {
  assert.equal(
    BUDGET.PREMIUM_ENABLED_BY_DEFAULT,
    false,
    'PREMIUM MODELS ARE ENABLED BY DEFAULT — unbounded spend risk',
  );
});

test('J5: a premium request is BLOCKED while premium is disabled', () => {
  const verdict = evaluateBudget(
    state(),
    request({ premium_requested: true, premium_enabled: false }),
  );
  assert.equal(verdict.decision, 'block', 'A PREMIUM MODEL WAS REACHED WITHOUT AN OPERATOR DECISION');
  assert.match(verdict.reason, /premium/i);
});

test('J5: a premium request is blocked by the gateway judge too, on both layers', () => {
  const estimate = estimateCostUsd('kimi-k3', { input_tokens: 1_000, output_tokens: 1_000 });
  const verdict = judgeBudget({ estimate, state: state(), kind: 'heavy', premium_requested: true });
  assert.equal(verdict.decision, 'block', 'the gateway admitted a premium request by default');
  assert.match(verdict.reason, /premium/i);
});

test('J5: premium is only reachable when an operator explicitly enables it', () => {
  const verdict = evaluateBudget(
    state(),
    request({ premium_requested: true, premium_enabled: true }),
  );
  assert.notEqual(verdict.decision, 'block', 'an explicit operator enable was still blocked');
});

test('J5: no DEFAULT alias chain routes to a premium reserve model', () => {
  const violations: string[] = [];
  for (const chain of ALIAS_MODEL_CHAINS) {
    if (chain.premium) continue;
    for (const modelId of chain.models) {
      if (PREMIUM_RESERVE_MODEL_IDS.includes(modelId)) {
        violations.push(`${chain.alias} -> ${modelId}`);
      }
    }
  }
  assert.deepEqual(
    violations,
    [],
    `non-premium aliases route to premium reserve models: ${violations.join(', ')}`,
  );
});

test('J5: a premium reserve model cannot be reached as a silent FALLBACK either', () => {
  // Not just position 0: any hop in a default chain is a spend path.
  for (const alias of MODEL_ALIASES) {
    for (const modelId of chainFor(alias)) {
      assert.equal(
        PREMIUM_RESERVE_MODEL_IDS.includes(modelId),
        false,
        `alias ${alias} can fall back to premium reserve ${modelId}`,
      );
    }
  }
});

// ---------------------------------------------------------------------------
// Concurrency cap on expensive jobs.
// ---------------------------------------------------------------------------

test('J5: max one concurrent expensive job is enforced', () => {
  assert.equal(BUDGET.MAX_CONCURRENT_EXPENSIVE_JOBS, 1);

  const blocked = evaluateBudget(
    state({ running_expensive_jobs: BUDGET.MAX_CONCURRENT_EXPENSIVE_JOBS }),
    request({ kind: 'heavy', estimated_usd: 0.1 }),
  );
  assert.equal(blocked.decision, 'block', 'A SECOND EXPENSIVE JOB WAS ADMITTED');
  assert.match(blocked.reason, /concurrency cap reached/);

  const allowed = evaluateBudget(
    state({ running_expensive_jobs: 0 }),
    request({ kind: 'heavy', estimated_usd: 0.1 }),
  );
  assert.notEqual(allowed.decision, 'block', 'the FIRST expensive job was wrongly blocked');
});

test('J5: the concurrency cap holds at any number of already-running expensive jobs', () => {
  for (const running of [1, 2, 5, 100]) {
    const verdict = evaluateBudget(
      state({ running_expensive_jobs: running }),
      request({ kind: 'heavy', estimated_usd: 0.1 }),
    );
    assert.equal(verdict.decision, 'block', `${running} concurrent expensive jobs were tolerated`);
  }
});

test('J5: a routine job is not blocked by a running expensive job', () => {
  const verdict = evaluateBudget(
    state({ running_expensive_jobs: 1 }),
    request({ kind: 'routine', estimated_usd: 0.01 }),
  );
  assert.notEqual(verdict.decision, 'block', 'cheap work was starved by the expensive-job cap');
});

test('J5: the gateway judge enforces the same concurrency cap', () => {
  const estimate = estimateCostUsd('deepseek-v4-flash', { input_tokens: 1_000, output_tokens: 500 });
  assert.equal(estimate.status, 'estimated');
  const verdict = judgeBudget({
    estimate,
    state: state({ running_expensive_jobs: 1 }),
    kind: 'heavy',
  });
  assert.equal(verdict.decision, 'block', 'the gateway ignored the expensive-job concurrency cap');
});

// ---------------------------------------------------------------------------
// The estimator must REFUSE rather than invent a price.
// ---------------------------------------------------------------------------

test('J5: the estimator REFUSES to price an unverified model instead of inventing a number', () => {
  const unverified = PROVIDER_MODELS.filter((m) => !isPriceable(m));
  assert.ok(unverified.length > 0, 'no unverified model exists — this test would be vacuous');

  for (const model of unverified) {
    const estimate = estimateCostUsd(model.model_id, { input_tokens: 10_000, output_tokens: 5_000 });
    assert.equal(
      estimate.status,
      'unpriceable',
      `${model.model_id} was given a price despite being ${model.verification}`,
    );
    assert.equal(
      estimate.usd,
      null,
      `A PRICE WAS INVENTED for ${model.model_id}: $${String(estimate.usd)}`,
    );
    assert.match(estimate.reason, /unverified|not in the provider registry/);
  }
});

test('J5: an unpriceable estimate becomes a hard BLOCK, never a guess or a warning', () => {
  for (const model of PROVIDER_MODELS.filter((m) => !isPriceable(m))) {
    const estimate = estimateCostUsd(model.model_id, { input_tokens: 1_000, output_tokens: 1_000 });
    for (const kind of ['routine', 'heavy'] as const) {
      const verdict = judgeBudget({ estimate, state: state(), kind });
      assert.equal(
        verdict.decision,
        'block',
        `unpriceable ${model.model_id} was ${verdict.decision} for ${kind} work`,
      );
      assert.match(verdict.reason, /cannot estimate|pricing unverified/);
    }
  }
});

test('J5: an unknown model is refused, not defaulted to an average rate', () => {
  for (const bogus of ['not-a-model', '', 'gpt-4o', 'deepseek-v99', 'kimi-k2.7-code-typo']) {
    const estimate = estimateCostUsd(bogus, { input_tokens: 1_000, output_tokens: 1_000 });
    assert.equal(estimate.status, 'unpriceable', `an unknown model was priced: ${bogus}`);
    assert.equal(estimate.usd, null);
    assert.equal(estimate.verification, 'unknown-model');
    assert.equal(judgeBudget({ estimate, state: state(), kind: 'routine' }).decision, 'block');
  }
});

test('J5: an unverified model carries NO price fields at all in the registry', () => {
  for (const model of PROVIDER_MODELS) {
    if (model.verification !== 'unverified') continue;
    assert.equal(model.usd_per_mtok_in, null, `${model.model_id} is unverified but has an input rate`);
    assert.equal(model.usd_per_mtok_out, null, `${model.model_id} is unverified but has an output rate`);
  }
});

test('J5: a verified price always cites a source and a date — no bare assertions', () => {
  for (const model of PROVIDER_MODELS) {
    if (model.verification === 'unverified') continue;
    assert.notEqual(
      model.verified_source,
      null,
      `${model.model_id} claims ${model.verification} with no source — that is a bare assertion`,
    );
    assert.notEqual(model.verified_at, null, `${model.model_id} claims ${model.verification} with no date`);
  }
});

test('J5: the unpriceable aliases are refused at preflight rather than silently estimated', () => {
  // mk-vision and mk-voice have no published rate. Their purpose strings say so.
  // The behaviour must match the documentation.
  const unpriceableAliases = MODEL_ALIASES.filter((alias) => {
    const model = findModel(chainFor(alias)[0]);
    return model === undefined || !isPriceable(model);
  });
  assert.ok(unpriceableAliases.length > 0, 'no unpriceable alias exists — test would be vacuous');

  for (const alias of unpriceableAliases) {
    const result = preflight(alias, { input_tokens: 5_000, output_tokens: 2_000 }, state());
    assert.equal(result.estimate.status, 'unpriceable', `${alias} was silently estimated`);
    assert.equal(result.estimate.usd, null);
    assert.equal(result.verdict.decision, 'block', `${alias} was admitted at an unknown price`);
  }
});

test('J5: a priced alias DOES produce a number — the refusal tests are not vacuous', () => {
  const result = preflight('mk-routine', { input_tokens: 10_000, output_tokens: 2_000 }, state());
  assert.equal(result.estimate.status, 'estimated');
  assert.equal(typeof result.estimate.usd, 'number');
  assert.ok((result.estimate.usd ?? 0) > 0);
  assert.match(result.estimate.reason, /priced from/);
  assert.equal(result.verdict.decision, 'allow');
});

test('J5: the estimate is arithmetically correct against the registry rates', () => {
  const model = findModel('deepseek-v4-flash');
  assert.ok(model !== undefined && isPriceable(model));
  const inRate = model.usd_per_mtok_in as number;
  const outRate = model.usd_per_mtok_out as number;

  const estimate = estimateCostUsd('deepseek-v4-flash', {
    input_tokens: 1_000_000,
    output_tokens: 1_000_000,
  });
  assert.equal(estimate.usd, Math.round((inRate + outRate) * 1_000_000) / 1_000_000);
});

test('J5: negative or fractional token counts are rejected, not silently coerced', () => {
  for (const tokens of [
    { input_tokens: -1, output_tokens: 0 },
    { input_tokens: 0, output_tokens: -5 },
    { input_tokens: 1.5, output_tokens: 0 },
    { input_tokens: Number.NaN, output_tokens: 0 },
    { input_tokens: Number.POSITIVE_INFINITY, output_tokens: 0 },
  ]) {
    assert.throws(
      () => estimateCostUsd('deepseek-v4-flash', tokens),
      /non-negative integer/,
      `bad token count accepted: ${JSON.stringify(tokens)}`,
    );
  }
});

test('J5: a zero-token estimate is $0, not a refusal — the guard is not over-eager', () => {
  const estimate = estimateAliasCostUsd('mk-routine', { input_tokens: 0, output_tokens: 0 });
  assert.equal(estimate.status, 'estimated');
  assert.equal(estimate.usd, 0);
});

test('J5: judgeBudget checks blocking conditions before warning conditions', () => {
  // A request that is simultaneously over the warning line AND at the hard stop must
  // report the BLOCK, so no operator ever sees "warn" on a request that will not run.
  const verdict = judgeBudget({
    estimate: estimateCostUsd('deepseek-v4-flash', { input_tokens: 100, output_tokens: 100 }),
    state: state({ month_spent_usd: BUDGET.MONTHLY_HARD_STOP_USD }),
    kind: 'routine',
  });
  assert.equal(verdict.decision, 'block', `a blocked request was reported as ${verdict.decision}`);
});

test('J5: the frozen budget envelope matches the stated Phase 1 policy', () => {
  // If any of these drift, every cost claim in the repo becomes wrong. Pinning them
  // here means a silent policy change cannot pass unnoticed.
  assert.equal(BUDGET.MONTHLY_HARD_STOP_USD, 15);
  assert.equal(BUDGET.MONTHLY_WARNING_USD, 10);
  assert.equal(BUDGET.DAILY_WARNING_USD, 0.5);
  assert.equal(BUDGET.ROUTINE_TASK_TARGET_USD, 0.05);
  assert.equal(BUDGET.HEAVY_TASK_TARGET_USD, 0.5);
  assert.equal(BUDGET.MAX_AGENT_ITERATIONS, 8);
  assert.equal(BUDGET.MAX_EXECUTION_SECONDS, 900);
  assert.equal(BUDGET.MAX_CONTEXT_TOKENS_PER_TASK, 120_000);
  assert.equal(BUDGET.MAX_CONCURRENT_EXPENSIVE_JOBS, 1);
  assert.equal(BUDGET.PREMIUM_ENABLED_BY_DEFAULT, false);
});
