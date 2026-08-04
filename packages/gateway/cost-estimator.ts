/**
 * Pre-flight cost estimation and budget adjudication.
 *
 * THE CORE GUARANTEE OF THIS FILE: when the chosen model's pricing is not
 * doc-verified, estimateCostUsd returns status 'unpriceable' with usd = null, and
 * judgeBudget turns that into a hard 'block'. It never falls back to an average,
 * a sibling model's rate, or a plausible-looking guess. A wrong number here
 * silently misreports real money, which is worse than refusing to answer.
 */

import type { BudgetDecision, BudgetState, BudgetVerdict } from '../contracts/budget.ts';
import { BUDGET } from '../contracts/budget.ts';
import type { ModelAlias } from '../contracts/models.ts';
import { findModel, isPriceable } from './provider-registry.ts';
import { primaryModelFor } from './alias-routes.ts';

const TOKENS_PER_MTOK = 1_000_000;

export type EstimateStatus = 'estimated' | 'unpriceable';

export interface TokenCounts {
  readonly input_tokens: number;
  readonly output_tokens: number;
}

export interface CostEstimate {
  readonly status: EstimateStatus;
  readonly model_id: string;
  /** null whenever status is 'unpriceable'. Never a placeholder number. */
  readonly usd: number | null;
  readonly verification: 'doc' | 'api' | 'unverified' | 'unknown-model';
  readonly reason: string;
}

/** Workload class, used to pick which BUDGET target applies. */
export type WorkloadKind = 'routine' | 'heavy';

export interface BudgetRequest {
  readonly estimate: CostEstimate;
  readonly state: BudgetState;
  readonly kind: WorkloadKind;
  /** Caller is asking for a premium tier model. */
  readonly premium_requested?: boolean;
  /** Operator override. Defaults to BUDGET.PREMIUM_ENABLED_BY_DEFAULT. */
  readonly premium_enabled?: boolean;
}

function assertTokenCounts(tokens: TokenCounts): void {
  for (const [name, value] of [
    ['input_tokens', tokens.input_tokens],
    ['output_tokens', tokens.output_tokens],
  ] as const) {
    if (!Number.isFinite(value) || value < 0 || !Number.isInteger(value)) {
      throw new TypeError(`cost-estimator: ${name} must be a non-negative integer, got ${value}`);
    }
  }
}

/** Rounds to whole cents-of-a-cent so tiny estimates stay meaningful. */
function round6(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

export function estimateCostUsd(modelId: string, tokens: TokenCounts): CostEstimate {
  assertTokenCounts(tokens);
  const model = findModel(modelId);
  if (!model) {
    return {
      status: 'unpriceable',
      model_id: modelId,
      usd: null,
      verification: 'unknown-model',
      reason: `cannot estimate, model ${modelId} is not in the provider registry`,
    };
  }
  if (!isPriceable(model)) {
    return {
      status: 'unpriceable',
      model_id: modelId,
      usd: null,
      verification: model.verification,
      reason: `cannot estimate, pricing unverified for ${modelId} — no official rate was found, so no dollar figure will be invented`,
    };
  }
  const inRate = model.usd_per_mtok_in as number;
  const outRate = model.usd_per_mtok_out as number;
  const usd = round6(
    (tokens.input_tokens / TOKENS_PER_MTOK) * inRate +
      (tokens.output_tokens / TOKENS_PER_MTOK) * outRate,
  );
  return {
    status: 'estimated',
    model_id: modelId,
    usd,
    verification: model.verification,
    reason: `priced from ${model.verified_source ?? 'unknown source'} read ${model.verified_at ?? 'never'} (in $${inRate}/Mtok, out $${outRate}/Mtok)`,
  };
}

/** Convenience: estimate for the alias's primary deployment. */
export function estimateAliasCostUsd(alias: ModelAlias, tokens: TokenCounts): CostEstimate {
  return estimateCostUsd(primaryModelFor(alias), tokens);
}

function verdict(decision: BudgetDecision, reason: string): BudgetVerdict {
  return Object.freeze({ decision, reason });
}

function targetFor(kind: WorkloadKind): number {
  return kind === 'heavy' ? BUDGET.HEAVY_TASK_TARGET_USD : BUDGET.ROUTINE_TASK_TARGET_USD;
}

/**
 * Adjudicates a request against BUDGET. Checks run hardest-first so a blocking
 * condition is never masked by a warning.
 */
export function judgeBudget(request: BudgetRequest): BudgetVerdict {
  const { estimate, state, kind } = request;
  const premiumEnabled = request.premium_enabled ?? BUDGET.PREMIUM_ENABLED_BY_DEFAULT;

  if (state.emergency_stopped) {
    return verdict('block', 'emergency stop is engaged; no model spend is permitted');
  }
  if (request.premium_requested === true && !premiumEnabled) {
    return verdict(
      'block',
      'premium tier requested but premium models are disabled by default; an operator must enable them explicitly',
    );
  }
  if (estimate.status === 'unpriceable' || estimate.usd === null) {
    return verdict(
      'block',
      `cannot estimate, pricing unverified — refusing to spend against an unknown price. ${estimate.reason}`,
    );
  }

  const usd = estimate.usd;
  const projectedMonth = round6(state.month_spent_usd + usd);
  const projectedDay = round6(state.day_spent_usd + usd);

  if (projectedMonth >= BUDGET.MONTHLY_HARD_STOP_USD) {
    return verdict(
      'block',
      `monthly hard stop: projected $${projectedMonth} reaches the $${BUDGET.MONTHLY_HARD_STOP_USD} ceiling`,
    );
  }
  if (kind === 'heavy' && state.running_expensive_jobs >= BUDGET.MAX_CONCURRENT_EXPENSIVE_JOBS) {
    return verdict(
      'block',
      `already running ${state.running_expensive_jobs} expensive job(s); the limit is ${BUDGET.MAX_CONCURRENT_EXPENSIVE_JOBS}`,
    );
  }
  if (projectedMonth > BUDGET.MONTHLY_WARNING_USD) {
    return verdict(
      'warn',
      `projected month spend $${projectedMonth} passes the $${BUDGET.MONTHLY_WARNING_USD} warning line`,
    );
  }
  if (projectedDay > BUDGET.DAILY_WARNING_USD) {
    return verdict(
      'warn',
      `projected day spend $${projectedDay} passes the $${BUDGET.DAILY_WARNING_USD} warning line`,
    );
  }
  const target = targetFor(kind);
  if (usd > target) {
    return verdict(
      'warn',
      `estimated $${usd} exceeds the ${kind} task target of $${target}; allowed but worth a look`,
    );
  }
  return verdict('allow', `estimated $${usd}, within the ${kind} target of $${target}`);
}

/** One-shot helper: price an alias and adjudicate in a single call. */
export function preflight(
  alias: ModelAlias,
  tokens: TokenCounts,
  state: BudgetState,
  kind: WorkloadKind = 'routine',
): { readonly estimate: CostEstimate; readonly verdict: BudgetVerdict } {
  const estimate = estimateAliasCostUsd(alias, tokens);
  return Object.freeze({ estimate, verdict: judgeBudget({ estimate, state, kind }) });
}
