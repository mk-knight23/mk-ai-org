/**
 * Spend state, pre-flight adjudication and the cost report.
 *
 * Two independent guards run on every intake and both must agree:
 *   1. `preflight` (packages/gateway/cost-estimator.ts) prices the alias. When the
 *      chosen model's price is not doc-verified it returns `unpriceable`, which is
 *      ALWAYS a block. There is no averaging, no sibling rate and no override.
 *   2. `evaluateBudget` (packages/reliability/budget-guard.ts) applies the frozen
 *      BUDGET limits to the projected day and month spend.
 *
 * Spend is read from the cost_ledger, which is the append-only source of truth;
 * tasks.spent_usd is a materialised sum of it and is never read as the authority.
 */

import type { BudgetState, BudgetVerdict } from '../contracts/budget.ts';
import type { AsyncSqlClient } from '../contracts/sql.ts';
import type { ModelAlias } from '../contracts/models.ts';
import type { RiskLevel } from '../contracts/task.ts';
import { preflight } from '../gateway/cost-estimator.ts';
import type { CostEstimate } from '../gateway/cost-estimator.ts';
import { evaluateBudget, readOnlyRequest } from '../reliability/index.ts';
import type { Clock } from '../core/clock.ts';
import { isHeavy } from './classify.ts';

/** Task states counted as an in-flight expensive job. */
export const EXPENSIVE_STATES: readonly string[] = Object.freeze(['running', 'validating']);

export interface SpendWindows {
  readonly day_usd: number;
  readonly month_usd: number;
  readonly total_usd: number;
}

function startOfUtcDay(iso: string): string {
  return `${iso.slice(0, 10)}T00:00:00.000Z`;
}

function startOfUtcMonth(iso: string): string {
  return `${iso.slice(0, 7)}-01T00:00:00.000Z`;
}

async function sumSince(sql: AsyncSqlClient, since: string | null): Promise<number> {
  const row = since === null
    ? await sql.get<{ total: number | null }>('SELECT SUM(usd) AS total FROM cost_ledger')
    : await sql.get<{ total: number | null }>(
        'SELECT SUM(usd) AS total FROM cost_ledger WHERE occurred_at >= ?',
        [since],
      );
  const total = row === undefined || row.total === null ? 0 : Number(row.total);
  return Number.isFinite(total) ? total : 0;
}

export async function readSpendWindows(sql: AsyncSqlClient, clock: Clock): Promise<SpendWindows> {
  const now = clock.now();
  return Object.freeze({
    day_usd: await sumSince(sql, startOfUtcDay(now)),
    month_usd: await sumSince(sql, startOfUtcMonth(now)),
    total_usd: await sumSince(sql, null),
  });
}

async function countExpensiveInFlight(sql: AsyncSqlClient): Promise<number> {
  const placeholders = EXPENSIVE_STATES.map(() => '?').join(', ');
  const row = await sql.get<{ n: number }>(
    `SELECT COUNT(*) AS n FROM tasks WHERE state IN (${placeholders}) AND risk IN ('high', 'critical')`,
    EXPENSIVE_STATES,
  );
  return row === undefined ? 0 : Number(row.n);
}

/** Assembles the frozen BudgetState from durable state only. */
export async function readBudgetState(
  sql: AsyncSqlClient,
  clock: Clock,
  emergencyStopped: boolean,
): Promise<BudgetState> {
  const windows = await readSpendWindows(sql, clock);
  return Object.freeze({
    month_spent_usd: windows.month_usd,
    day_spent_usd: windows.day_usd,
    running_expensive_jobs: await countExpensiveInFlight(sql),
    emergency_stopped: emergencyStopped,
  });
}

export interface AdjudicationInput {
  readonly alias: ModelAlias | null;
  readonly risk: RiskLevel;
  readonly input_tokens: number;
  readonly output_tokens: number;
  readonly premium_enabled: boolean;
}

export interface Adjudication {
  readonly decision: BudgetVerdict['decision'];
  readonly reason: string;
  /** null only when the task plans no model call at all. */
  readonly estimate: CostEstimate | null;
  readonly estimated_usd: number;
}

/**
 * Runs both guards. The strictest answer wins, and an `unpriceable` estimate is a
 * block before any limit arithmetic happens — you cannot compare an unknown price
 * against a threshold, so refusing is the only truthful option.
 */
export function adjudicate(
  state: BudgetState,
  input: AdjudicationInput,
): Adjudication {
  if (input.alias === null) {
    // No alias means no model call is planned (status/admin/unknown intents).
    const verdict = evaluateBudget(state, readOnlyRequest());
    return Object.freeze({
      decision: verdict.decision,
      reason: `no model call planned; ${verdict.reason}`,
      estimate: null,
      estimated_usd: 0,
    });
  }

  const kind = isHeavy(input.risk) ? 'heavy' : 'routine';
  const priced = preflight(
    input.alias,
    { input_tokens: input.input_tokens, output_tokens: input.output_tokens },
    state,
    kind,
  );

  if (priced.verdict.decision === 'block') {
    return Object.freeze({
      decision: 'block',
      reason: priced.verdict.reason,
      estimate: priced.estimate,
      estimated_usd: 0,
    });
  }

  const estimatedUsd = priced.estimate.usd ?? 0;
  const guard = evaluateBudget(state, {
    kind,
    estimated_usd: estimatedUsd,
    premium_requested: false,
    premium_enabled: input.premium_enabled,
    iterations: 0,
    execution_seconds: 0,
    context_tokens: input.input_tokens + input.output_tokens,
  });

  if (guard.decision === 'block') {
    return Object.freeze({
      decision: 'block',
      reason: guard.reason,
      estimate: priced.estimate,
      estimated_usd: estimatedUsd,
    });
  }

  const decision = guard.decision === 'warn' || priced.verdict.decision === 'warn' ? 'warn' : 'allow';
  return Object.freeze({
    decision,
    reason: `cost preflight: ${priced.verdict.reason} | budget guard: ${guard.reason}`,
    estimate: priced.estimate,
    estimated_usd: estimatedUsd,
  });
}

export interface ProviderSpend {
  readonly provider: string;
  readonly usd: number;
  readonly calls: number;
  readonly tokens_in: number;
  readonly tokens_out: number;
}

export interface CostReport {
  readonly windows: SpendWindows;
  readonly ledger_rows: number;
  readonly by_provider: readonly ProviderSpend[];
  readonly tasks_spent_usd_total: number;
  /** True when the materialised tasks.spent_usd total equals the ledger total. */
  readonly ledger_matches_tasks: boolean;
  readonly limits: Readonly<Record<string, number>>;
}

const USD_TOLERANCE = 0.000_001;

/** Cost summary straight from the ledger. Reports the reconciliation, not a claim. */
export async function buildCostReport(
  sql: AsyncSqlClient,
  clock: Clock,
  limits: Readonly<Record<string, number>>,
): Promise<CostReport> {
  const windows = await readSpendWindows(sql, clock);
  const rows = await sql.all<{
    provider: string;
    usd: number | null;
    calls: number;
    tokens_in: number | null;
    tokens_out: number | null;
  }>(
    `SELECT provider, SUM(usd) AS usd, COUNT(*) AS calls,
            SUM(tokens_in) AS tokens_in, SUM(tokens_out) AS tokens_out
       FROM cost_ledger GROUP BY provider ORDER BY provider`,
  );
  const countRow = await sql.get<{ n: number }>('SELECT COUNT(*) AS n FROM cost_ledger');
  const tasksRow = await sql.get<{ total: number | null }>('SELECT SUM(spent_usd) AS total FROM tasks');
  const tasksTotal = tasksRow === undefined || tasksRow.total === null ? 0 : Number(tasksRow.total);

  return Object.freeze({
    windows,
    ledger_rows: countRow === undefined ? 0 : Number(countRow.n),
    by_provider: Object.freeze(
      rows.map((r) =>
        Object.freeze({
          provider: r.provider,
          usd: r.usd === null ? 0 : Number(r.usd),
          calls: Number(r.calls),
          tokens_in: r.tokens_in === null ? 0 : Number(r.tokens_in),
          tokens_out: r.tokens_out === null ? 0 : Number(r.tokens_out),
        }),
      ),
    ),
    tasks_spent_usd_total: tasksTotal,
    ledger_matches_tasks: Math.abs(tasksTotal - windows.total_usd) < USD_TOLERANCE,
    limits,
  });
}
