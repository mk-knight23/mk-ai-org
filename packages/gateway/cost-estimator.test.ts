import test from 'node:test';
import assert from 'node:assert/strict';
import type { BudgetState } from '../contracts/budget.ts';
import { BUDGET } from '../contracts/budget.ts';
import {
  estimateAliasCostUsd,
  estimateCostUsd,
  judgeBudget,
  preflight,
} from './cost-estimator.ts';

const CLEAN: BudgetState = Object.freeze({
  month_spent_usd: 0,
  day_spent_usd: 0,
  running_expensive_jobs: 0,
  emergency_stopped: false,
});

function state(patch: Partial<BudgetState>): BudgetState {
  return Object.freeze({ ...CLEAN, ...patch });
}

test('prices a doc-verified model from its published rates', () => {
  // deepseek-v4-flash: $0.14/Mtok in, $0.28/Mtok out.
  const estimate = estimateCostUsd('deepseek-v4-flash', {
    input_tokens: 1_000_000,
    output_tokens: 1_000_000,
  });
  assert.equal(estimate.status, 'estimated');
  assert.equal(estimate.usd, 0.42);
  assert.equal(estimate.verification, 'doc');
  assert.match(estimate.reason, /api-docs\.deepseek\.com/);
});

test('scales linearly and rounds without losing small amounts', () => {
  const estimate = estimateCostUsd('glm-4.7-flashx', { input_tokens: 10_000, output_tokens: 2_000 });
  // 0.01 * 0.07 + 0.002 * 0.4 = 0.0007 + 0.0008 = 0.0015
  assert.equal(estimate.usd, 0.0015);
});

test('a documented free tier prices at zero rather than being treated as unknown', () => {
  const estimate = estimateCostUsd('glm-4.7-flash', {
    input_tokens: 500_000,
    output_tokens: 500_000,
  });
  assert.equal(estimate.status, 'estimated');
  assert.equal(estimate.usd, 0);
});

// ---------------------------------------------------------------------------
// The anti-fabrication guarantee. These two tests are the point of this module.
// ---------------------------------------------------------------------------

test('REFUSES to estimate when the model pricing is unverified', () => {
  const estimate = estimateCostUsd('qwen3-vl-plus', {
    input_tokens: 1_000_000,
    output_tokens: 1_000_000,
  });
  assert.equal(estimate.status, 'unpriceable');
  assert.equal(estimate.usd, null, 'an unverified model must never be given a number');
  assert.equal(estimate.verification, 'unverified');
  assert.match(estimate.reason, /cannot estimate, pricing unverified/);
  assert.match(estimate.reason, /no dollar figure will be invented/);
});

test('an unpriceable estimate is a hard block, never an optimistic allow', () => {
  const estimate = estimateCostUsd('speech-2.8-hd', { input_tokens: 100, output_tokens: 100 });
  const verdict = judgeBudget({ estimate, state: CLEAN, kind: 'routine' });
  assert.equal(verdict.decision, 'block');
  assert.match(verdict.reason, /cannot estimate, pricing unverified/);
  assert.match(verdict.reason, /refusing to spend against an unknown price/);
});

test('an unknown model id is unpriceable, not silently defaulted', () => {
  const estimate = estimateCostUsd('some-model-that-does-not-exist', {
    input_tokens: 1,
    output_tokens: 1,
  });
  assert.equal(estimate.status, 'unpriceable');
  assert.equal(estimate.usd, null);
  assert.equal(estimate.verification, 'unknown-model');
  assert.equal(judgeBudget({ estimate, state: CLEAN, kind: 'routine' }).decision, 'block');
});

test('rejects nonsense token counts at the boundary instead of computing garbage', () => {
  assert.throws(
    () => estimateCostUsd('deepseek-v4-flash', { input_tokens: -1, output_tokens: 0 }),
    /non-negative integer/,
  );
  assert.throws(
    () => estimateCostUsd('deepseek-v4-flash', { input_tokens: 1.5, output_tokens: 0 }),
    /non-negative integer/,
  );
  assert.throws(
    () => estimateCostUsd('deepseek-v4-flash', { input_tokens: Number.NaN, output_tokens: 0 }),
    /non-negative integer/,
  );
});

// ---------------------------------------------------------------------------
// Budget adjudication
// ---------------------------------------------------------------------------

const CHEAP = estimateCostUsd('deepseek-v4-flash', { input_tokens: 10_000, output_tokens: 2_000 });

test('a cheap routine job inside target is allowed', () => {
  const verdict = judgeBudget({ estimate: CHEAP, state: CLEAN, kind: 'routine' });
  assert.equal(verdict.decision, 'allow');
  assert.match(verdict.reason, /within the routine target/);
});

test('emergency stop beats everything', () => {
  const verdict = judgeBudget({
    estimate: CHEAP,
    state: state({ emergency_stopped: true }),
    kind: 'routine',
  });
  assert.equal(verdict.decision, 'block');
  assert.match(verdict.reason, /emergency stop/);
});

test('premium is disabled by default and requesting it blocks', () => {
  assert.equal(BUDGET.PREMIUM_ENABLED_BY_DEFAULT, false);
  const blocked = judgeBudget({
    estimate: CHEAP,
    state: CLEAN,
    kind: 'routine',
    premium_requested: true,
  });
  assert.equal(blocked.decision, 'block');
  assert.match(blocked.reason, /premium models are disabled by default/);

  const allowed = judgeBudget({
    estimate: CHEAP,
    state: CLEAN,
    kind: 'routine',
    premium_requested: true,
    premium_enabled: true,
  });
  assert.equal(allowed.decision, 'allow');
});

test('monthly hard stop blocks before any warning is considered', () => {
  const verdict = judgeBudget({
    estimate: CHEAP,
    state: state({ month_spent_usd: BUDGET.MONTHLY_HARD_STOP_USD }),
    kind: 'routine',
  });
  assert.equal(verdict.decision, 'block');
  assert.match(verdict.reason, /monthly hard stop/);
});

test('concurrent expensive jobs are capped', () => {
  const heavy = estimateCostUsd('kimi-k2.7-code', { input_tokens: 50_000, output_tokens: 20_000 });
  const verdict = judgeBudget({
    estimate: heavy,
    state: state({ running_expensive_jobs: BUDGET.MAX_CONCURRENT_EXPENSIVE_JOBS }),
    kind: 'heavy',
  });
  assert.equal(verdict.decision, 'block');
  assert.match(verdict.reason, /expensive job/);
});

test('monthly and daily warning lines produce warn, not block', () => {
  const monthly = judgeBudget({
    estimate: CHEAP,
    state: state({ month_spent_usd: BUDGET.MONTHLY_WARNING_USD }),
    kind: 'routine',
  });
  assert.equal(monthly.decision, 'warn');
  assert.match(monthly.reason, /month spend/);

  const daily = judgeBudget({
    estimate: CHEAP,
    state: state({ day_spent_usd: BUDGET.DAILY_WARNING_USD }),
    kind: 'routine',
  });
  assert.equal(daily.decision, 'warn');
  assert.match(daily.reason, /day spend/);
});

test('exceeding the per-task target warns but still allows', () => {
  const big = estimateCostUsd('kimi-k2.7-code', { input_tokens: 100_000, output_tokens: 20_000 });
  assert.ok((big.usd as number) > BUDGET.ROUTINE_TASK_TARGET_USD);
  const verdict = judgeBudget({ estimate: big, state: CLEAN, kind: 'routine' });
  assert.equal(verdict.decision, 'warn');
  assert.match(verdict.reason, /exceeds the routine task target/);
});

test('alias-level helpers agree with the routing table', () => {
  const viaAlias = estimateAliasCostUsd('mk-routine', {
    input_tokens: 10_000,
    output_tokens: 2_000,
  });
  assert.equal(viaAlias.model_id, 'deepseek-v4-flash');
  assert.equal(viaAlias.usd, CHEAP.usd);
});

test('preflight blocks vision today because its price is unpublished', () => {
  const { estimate, verdict } = preflight('mk-vision', { input_tokens: 1000, output_tokens: 500 }, CLEAN);
  assert.equal(estimate.status, 'unpriceable');
  assert.equal(verdict.decision, 'block');
});

test('preflight allows a cheap routine call', () => {
  const { estimate, verdict } = preflight('mk-fast', { input_tokens: 2000, output_tokens: 500 }, CLEAN);
  assert.equal(estimate.status, 'estimated');
  assert.equal(verdict.decision, 'allow');
});
