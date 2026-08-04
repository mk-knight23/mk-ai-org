/**
 * FROZEN CONTRACT — Gate 0. Budget and loop limits.
 * Owner: Agent 00 Program Director. Values are Phase 1 policy from the directive.
 *
 * MONTHLY_HARD_STOP_USD covers MODEL spend only; it excludes infrastructure, which Team B
 * costed at roughly $10-11/month. So the overall $10-20 target is the EXPECTED total
 * (~$11-16/month), while the worst case at this hard stop is ~$26/month. The ceiling sits
 * deliberately far above expected spend, because a guard that trips during ordinary use gets
 * raised or switched off. If $20 must be a true ceiling on the total, this value has to come
 * down to roughly 8 — an operator decision about risk appetite.
 * See coordination/decisions/0007-cost-envelope-vs-hard-stop.md and infra/DEPLOY.md §16.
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
