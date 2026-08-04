/**
 * FROZEN CONTRACT — Gate 0. Budget and loop limits.
 * Owner: Agent 00 Program Director. Values are Phase 1 policy from the directive.
 */

export const BUDGET = Object.freeze({
  ROUTINE_TASK_TARGET_USD: 0.05,
  HEAVY_TASK_TARGET_USD: 0.5,
  DAILY_WARNING_USD: 0.5,
  MONTHLY_WARNING_USD: 10,
  MONTHLY_HARD_STOP_USD: 15,
  PREMIUM_ENABLED_BY_DEFAULT: false,
  MAX_AGENT_ITERATIONS: 8,
  MAX_EXECUTION_SECONDS: 900,
  MAX_CONTEXT_TOKENS_PER_TASK: 120_000,
  MAX_CONCURRENT_EXPENSIVE_JOBS: 1,
});

export const BUDGET_DECISIONS = ['allow', 'warn', 'block'] as const;
export type BudgetDecision = (typeof BUDGET_DECISIONS)[number];

export interface BudgetState {
  readonly month_spent_usd: number;
  readonly day_spent_usd: number;
  readonly running_expensive_jobs: number;
  readonly emergency_stopped: boolean;
}

export interface BudgetVerdict {
  readonly decision: BudgetDecision;
  readonly reason: string;
}
