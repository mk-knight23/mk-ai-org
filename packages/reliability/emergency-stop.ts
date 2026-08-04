/**
 * Durable emergency stop. Owner: Team I.
 *
 * The flag lives in the database, not in process memory, so a crash or restart while
 * stopped stays stopped. Intake of new spending work is refused; read-only status is
 * always served; risky in-flight work is marked for safe cancellation rather than
 * killed, because this package cannot know whether a worker is mid-write.
 */

import type { EventEnvelope } from '../contracts/events.ts';
import type { RiskLevel, TaskState } from '../contracts/task.ts';
import type { SqlClient } from '../contracts/sql.ts';
import { createEvent, RELIABILITY_ACTORS } from './event.ts';
import type { Clock } from './timing.ts';

export const STOP_FLAG_KEY = 'emergency_stop';

/** Risk levels whose in-flight work is marked for cancellation when stopping. */
export const RISKY_LEVELS: readonly RiskLevel[] = Object.freeze(['high', 'critical']);

/** In-flight states that can still be cancelled safely. */
export const CANCELLABLE_STATES: readonly TaskState[] = Object.freeze([
  'queued',
  'running',
  'awaiting_approval',
  'validating',
]);

export const CANCELLATION_STATUSES = ['marked', 'released'] as const;
export type CancellationStatus = (typeof CANCELLATION_STATUSES)[number];

const SCHEMA = `
CREATE TABLE IF NOT EXISTS system_flags (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  actor      TEXT NOT NULL,
  reason     TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS cancellation_marks (
  task_id    TEXT PRIMARY KEY,
  risk       TEXT NOT NULL,
  task_state TEXT NOT NULL,
  status     TEXT NOT NULL,
  reason     TEXT NOT NULL,
  marked_at  TEXT NOT NULL
);
`;

export function initEmergencyStop(sql: SqlClient): void {
  sql.exec(SCHEMA);
}

export interface StopFlag {
  readonly stopped: boolean;
  readonly actor: string | null;
  readonly reason: string | null;
  readonly updated_at: string | null;
}

const NOT_STOPPED: StopFlag = Object.freeze({
  stopped: false,
  actor: null,
  reason: null,
  updated_at: null,
});

export function readStopFlag(sql: SqlClient): StopFlag {
  const row = sql.get<{ value: string; actor: string; reason: string; updated_at: string }>(
    'SELECT value, actor, reason, updated_at FROM system_flags WHERE key = ?',
    [STOP_FLAG_KEY],
  );
  if (row === undefined) return NOT_STOPPED;
  return Object.freeze({
    stopped: row.value === 'on',
    actor: row.actor,
    reason: row.reason,
    updated_at: row.updated_at,
  });
}

export function isStopped(sql: SqlClient): boolean {
  return readStopFlag(sql).stopped;
}

export interface InFlightTask {
  readonly task_id: string;
  readonly risk: RiskLevel;
  readonly state: TaskState;
}

export interface StopDeps {
  readonly clock: Clock;
  readonly newId?: () => string;
}

export interface CancellationMark {
  readonly task_id: string;
  readonly risk: RiskLevel;
  readonly task_state: TaskState;
  readonly status: CancellationStatus;
  readonly reason: string;
  readonly marked_at: string;
}

export interface StopResult {
  readonly already_stopped: boolean;
  readonly flag: StopFlag;
  /** Task ids marked for safe cancellation. */
  readonly marked_for_cancellation: readonly string[];
  readonly event: EventEnvelope<{
    readonly reason: string;
    readonly marked_for_cancellation: readonly string[];
  }>;
}

function writeFlag(
  sql: SqlClient,
  value: 'on' | 'off',
  actor: string,
  reason: string,
  ts: string,
): void {
  sql.run(
    `INSERT INTO system_flags (key, value, actor, reason, updated_at)
     VALUES (?,?,?,?,?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, actor = excluded.actor,
       reason = excluded.reason, updated_at = excluded.updated_at`,
    [STOP_FLAG_KEY, value, actor, reason, ts],
  );
}

export function shouldMarkForCancellation(task: InFlightTask): boolean {
  return RISKY_LEVELS.includes(task.risk) && CANCELLABLE_STATES.includes(task.state);
}

export interface EngageInput {
  readonly actor: string;
  readonly reason: string;
  readonly in_flight?: readonly InFlightTask[];
}

export function engageEmergencyStop(
  sql: SqlClient,
  input: EngageInput,
  deps: StopDeps,
): StopResult {
  const ts = new Date(deps.clock()).toISOString();
  const inFlight = input.in_flight ?? [];

  const marked = sql.transaction(() => {
    const before = readStopFlag(sql);
    writeFlag(sql, 'on', input.actor, input.reason, ts);
    const ids: string[] = [];
    for (const task of inFlight) {
      if (!shouldMarkForCancellation(task)) continue;
      sql.run(
        `INSERT INTO cancellation_marks (task_id, risk, task_state, status, reason, marked_at)
         VALUES (?,?,?,?,?,?)
         ON CONFLICT(task_id) DO UPDATE SET status = excluded.status, reason = excluded.reason,
           marked_at = excluded.marked_at`,
        [
          task.task_id,
          task.risk,
          task.state,
          'marked',
          `emergency stop: ${input.reason}`,
          ts,
        ],
      );
      ids.push(task.task_id);
    }
    return { already: before.stopped, ids };
  });

  const event = createEvent<{ reason: string; marked_for_cancellation: readonly string[] }>(
    {
      type: 'emergency.stop',
      idempotency_key: `emergency.stop:${ts}`,
      task_id: null,
      actor: input.actor,
      payload: { reason: input.reason, marked_for_cancellation: Object.freeze([...marked.ids]) },
    },
    deps,
  );

  return Object.freeze({
    already_stopped: marked.already,
    flag: readStopFlag(sql),
    marked_for_cancellation: Object.freeze([...marked.ids]),
    event,
  });
}

export interface ResumeResult {
  readonly resumed: boolean;
  readonly flag: StopFlag;
  readonly released: readonly string[];
  readonly event: EventEnvelope<{ readonly reason: string; readonly released: readonly string[] }>;
}

export interface ResumeInput {
  readonly actor: string;
  readonly reason: string;
}

/** Controlled resume: clears the flag, releases cancellation marks, emits emergency.resume. */
export function resumeFromEmergencyStop(
  sql: SqlClient,
  input: ResumeInput,
  deps: StopDeps,
): ResumeResult {
  const ts = new Date(deps.clock()).toISOString();

  const outcome = sql.transaction(() => {
    const before = readStopFlag(sql);
    writeFlag(sql, 'off', input.actor, input.reason, ts);
    const marks = sql.all<{ task_id: string }>(
      'SELECT task_id FROM cancellation_marks WHERE status = ?',
      ['marked'],
    );
    sql.run('UPDATE cancellation_marks SET status = ?, marked_at = ? WHERE status = ?', [
      'released',
      ts,
      'marked',
    ]);
    return { wasStopped: before.stopped, released: marks.map((m) => m.task_id) };
  });

  const event = createEvent<{ reason: string; released: readonly string[] }>(
    {
      type: 'emergency.resume',
      idempotency_key: `emergency.resume:${ts}`,
      task_id: null,
      actor: input.actor,
      payload: { reason: input.reason, released: Object.freeze([...outcome.released]) },
    },
    deps,
  );

  return Object.freeze({
    resumed: outcome.wasStopped,
    flag: readStopFlag(sql),
    released: Object.freeze([...outcome.released]),
    event,
  });
}

export function listCancellationMarks(
  sql: SqlClient,
  status?: CancellationStatus,
): CancellationMark[] {
  if (status !== undefined) {
    return sql.all<CancellationMark>(
      'SELECT * FROM cancellation_marks WHERE status = ? ORDER BY task_id ASC',
      [status],
    );
  }
  return sql.all<CancellationMark>('SELECT * FROM cancellation_marks ORDER BY task_id ASC');
}

export interface IntakeDecision {
  readonly admitted: boolean;
  readonly reason: string;
}

/**
 * Gate for new work. Read-only requests (status, health, budget report) are always
 * admitted so the operator can inspect the system that just refused them.
 */
export function admitIntake(
  sql: SqlClient,
  request: { readonly read_only: boolean; readonly description: string },
): IntakeDecision {
  const flag = readStopFlag(sql);
  if (!flag.stopped) {
    return Object.freeze({ admitted: true, reason: 'intake open' });
  }
  if (request.read_only) {
    return Object.freeze({
      admitted: true,
      reason: `emergency stop engaged (${flag.reason ?? 'no reason recorded'}); read-only request "${request.description}" still served`,
    });
  }
  return Object.freeze({
    admitted: false,
    reason: `emergency stop engaged by ${flag.actor ?? 'unknown'} at ${flag.updated_at ?? 'unknown time'}: ${flag.reason ?? 'no reason recorded'}`,
  });
}
