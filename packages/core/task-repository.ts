/**
 * Data access for the tasks table. Pure persistence: no policy, no decisions.
 * All transition policy lives in task-service.ts, which is the only caller that
 * should invoke updateStateConditional().
 */

import type { SqlClient } from '../contracts/sql.ts';
import type { Intent, RiskLevel, TaskRecord, TaskState, Worker } from '../contracts/task.ts';

export type TaskSource = TaskRecord['source'];

export const TASK_COLUMNS = `id, operator, source, project, intent, risk, worker, model_alias,
  real_model, budget_usd, spent_usd, state, goal, result, failure, iterations, max_iterations,
  created_at, updated_at, idempotency_key`;

const INSERT_TASK = `
  INSERT INTO tasks (id, operator, source, project, intent, risk, worker, model_alias, real_model,
    budget_usd, spent_usd, state, goal, result, failure, iterations, max_iterations,
    created_at, updated_at, idempotency_key)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT (idempotency_key) DO NOTHING
`;

function textOrNull(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

/**
 * Coerces a driver row into a TaskRecord. The explicit Number() calls matter:
 * SQLite returns REAL as a JS number while node-postgres returns NUMERIC as a string.
 */
export function rowToTask(row: Record<string, unknown>): TaskRecord {
  return {
    id: String(row.id),
    operator: String(row.operator),
    source: row.source as TaskSource,
    project: textOrNull(row.project),
    intent: row.intent as Intent,
    risk: row.risk as RiskLevel,
    worker: row.worker as Worker,
    model_alias: textOrNull(row.model_alias),
    real_model: textOrNull(row.real_model),
    budget_usd: Number(row.budget_usd),
    spent_usd: Number(row.spent_usd),
    state: row.state as TaskState,
    goal: String(row.goal),
    result: textOrNull(row.result),
    failure: textOrNull(row.failure),
    iterations: Number(row.iterations),
    max_iterations: Number(row.max_iterations),
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
    idempotency_key: String(row.idempotency_key),
  };
}

export function selectTask(client: SqlClient, taskId: string): TaskRecord | undefined {
  const row = client.get<Record<string, unknown>>(
    `SELECT ${TASK_COLUMNS} FROM tasks WHERE id = ?`,
    [taskId],
  );
  return row === undefined ? undefined : rowToTask(row);
}

export function selectTaskByIdempotencyKey(
  client: SqlClient,
  key: string,
): TaskRecord | undefined {
  const row = client.get<Record<string, unknown>>(
    `SELECT ${TASK_COLUMNS} FROM tasks WHERE idempotency_key = ?`,
    [key],
  );
  return row === undefined ? undefined : rowToTask(row);
}

export function selectTasksByState(client: SqlClient, state: TaskState): TaskRecord[] {
  return client
    .all<Record<string, unknown>>(
      `SELECT ${TASK_COLUMNS} FROM tasks WHERE state = ? ORDER BY created_at, id`,
      [state],
    )
    .map(rowToTask);
}

export function selectState(client: SqlClient, taskId: string): string | null {
  const row = client.get<{ state: string }>('SELECT state FROM tasks WHERE id = ?', [taskId]);
  return row === undefined ? null : row.state;
}

export interface NewTaskRow {
  readonly id: string;
  readonly operator: string;
  readonly source: TaskSource;
  readonly project: string | null;
  readonly intent: Intent;
  readonly risk: RiskLevel;
  readonly worker: Worker;
  readonly model_alias: string | null;
  readonly real_model: string | null;
  readonly budget_usd: number;
  readonly goal: string;
  readonly max_iterations: number;
  readonly created_at: string;
  readonly idempotency_key: string;
}

/** Returns 1 when the row was inserted, 0 when the idempotency key already existed. */
export function insertTask(client: SqlClient, row: NewTaskRow): number {
  return client.run(INSERT_TASK, [
    row.id,
    row.operator,
    row.source,
    row.project,
    row.intent,
    row.risk,
    row.worker,
    row.model_alias,
    row.real_model,
    row.budget_usd,
    0,
    'received',
    row.goal,
    null,
    null,
    0,
    row.max_iterations,
    row.created_at,
    row.created_at,
    row.idempotency_key,
  ]).changes;
}

export interface ConditionalStateUpdate {
  readonly taskId: string;
  readonly from: TaskState;
  readonly to: TaskState;
  readonly updatedAt: string;
  readonly iterationDelta: number;
  readonly result: string | null;
  readonly failure: string | null;
}

/**
 * Optimistic concurrency primitive. The WHERE clause pins the expected `from`
 * state, so exactly one of two competing writers can match a row. Returns the
 * number of rows changed; the caller MUST treat anything other than 1 as a conflict.
 */
export function updateStateConditional(client: SqlClient, update: ConditionalStateUpdate): number {
  return client.run(
    `UPDATE tasks
        SET state = ?,
            updated_at = ?,
            iterations = iterations + ?,
            result = COALESCE(?, result),
            failure = COALESCE(?, failure)
      WHERE id = ? AND state = ?`,
    [
      update.to,
      update.updatedAt,
      update.iterationDelta,
      update.result,
      update.failure,
      update.taskId,
      update.from,
    ],
  ).changes;
}

export function insertCostRow(
  client: SqlClient,
  row: {
    id: string;
    task_id: string;
    alias: string;
    real_model: string;
    provider: string;
    tokens_in: number;
    tokens_out: number;
    usd: number;
    occurred_at: string;
  },
): void {
  client.run(
    `INSERT INTO cost_ledger (id, task_id, alias, real_model, provider, tokens_in, tokens_out, usd, occurred_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      row.id,
      row.task_id,
      row.alias,
      row.real_model,
      row.provider,
      row.tokens_in,
      row.tokens_out,
      row.usd,
      row.occurred_at,
    ],
  );
}

/** Returns 1 on success. Anything else means the task disappeared. */
export function incrementSpend(
  client: SqlClient,
  taskId: string,
  usd: number,
  updatedAt: string,
): number {
  return client.run('UPDATE tasks SET spent_usd = spent_usd + ?, updated_at = ? WHERE id = ?', [
    usd,
    updatedAt,
    taskId,
  ]).changes;
}

export function countTaskEvents(client: SqlClient, taskId: string): number {
  const row = client.get<{ n: number }>(
    'SELECT COUNT(*) AS n FROM task_events WHERE task_id = ?',
    [taskId],
  );
  return row === undefined ? 0 : Number(row.n);
}
