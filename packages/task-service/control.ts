/**
 * Contract 5 — emergency stop, resume, safe cancellation — plus the read-only
 * surfaces that must keep answering while the system is stopped.
 *
 * The stop flag is durable database state (packages/reliability/emergency-stop.ts),
 * not a process variable, so a restart while stopped stays stopped. `/health`,
 * `/healthz`, `/status` and `/cost` never consult the flag as a gate: an operator
 * who has just stopped the system is exactly the person who needs to see it.
 */

import type { RiskLevel, TaskState } from '../contracts/task.ts';
import { isLegalTransition } from '../contracts/task.ts';
import {
  CANCELLABLE_STATES,
  RISKY_LEVELS,
  engageEmergencyStop,
  listCancellationMarks,
  readStopFlag,
  resumeFromEmergencyStop,
  runHealthChecks,
} from '../reliability/index.ts';
import type { HealthReport, InFlightTask } from '../reliability/index.ts';
import { BUDGET } from '../contracts/budget.ts';
import { buildCostReport, readSpendWindows } from './budget.ts';
import { describeConfig } from './config.ts';
import type { Services } from './wiring.ts';

const MAX_REASON_LENGTH = 500;

function reasonFrom(body: unknown, fallback: string): string {
  if (body === null || typeof body !== 'object') return fallback;
  const raw = (body as Record<string, unknown>).reason;
  if (typeof raw !== 'string' || raw.trim().length === 0) return fallback;
  return raw.trim().slice(0, MAX_REASON_LENGTH);
}

function actorFrom(body: unknown, fallback: string): string {
  if (body === null || typeof body !== 'object') return fallback;
  const raw = (body as Record<string, unknown>).actor;
  if (typeof raw !== 'string' || raw.trim().length === 0) return fallback;
  return raw.trim().slice(0, 200);
}

/** Risky in-flight work, read from durable state, for the stop to mark. */
async function riskyInFlight(services: Services): Promise<readonly InFlightTask[]> {
  const statePlaceholders = CANCELLABLE_STATES.map(() => '?').join(', ');
  const riskPlaceholders = RISKY_LEVELS.map(() => '?').join(', ');
  const rows = await services.client.all<{ id: string; risk: string; state: string }>(
    `SELECT id, risk, state FROM tasks
      WHERE state IN (${statePlaceholders}) AND risk IN (${riskPlaceholders})
      ORDER BY updated_at, id LIMIT 500`,
    [...CANCELLABLE_STATES, ...RISKY_LEVELS],
  );
  return Object.freeze(
    rows.map((row) =>
      Object.freeze({ task_id: row.id, risk: row.risk as RiskLevel, state: row.state as TaskState }),
    ),
  );
}

export async function engageStop(services: Services, body: unknown): Promise<Readonly<Record<string, unknown>>> {
  const result = await engageEmergencyStop(
    services.client,
    {
      actor: actorFrom(body, 'operator'),
      reason: reasonFrom(body, 'emergency stop'),
      in_flight: await riskyInFlight(services),
    },
    { clock: services.msClock, newId: () => services.ids.next() },
  );
  services.log({
    level: 'warn',
    event: 'emergency_stop',
    detail: `marked ${result.marked_for_cancellation.length} task(s) for cancellation`,
  });
  return Object.freeze({
    stopped: true,
    already_stopped: result.already_stopped,
    marked_for_cancellation: result.marked_for_cancellation,
    /** The read-only surfaces stay up by construction; nothing gates them. */
    read_only_endpoints_still_served: true,
    event_id: result.event.id,
  });
}

export async function releaseStop(services: Services, body: unknown): Promise<Readonly<Record<string, unknown>>> {
  const result = await resumeFromEmergencyStop(
    services.client,
    { actor: actorFrom(body, 'operator'), reason: reasonFrom(body, 'operator resume') },
    { clock: services.msClock, newId: () => services.ids.next() },
  );
  services.log({ level: 'warn', event: 'emergency_resume', detail: `released ${result.released.length}` });
  return Object.freeze({
    stopped: false,
    was_stopped: result.resumed,
    released: result.released,
    event_id: result.event.id,
  });
}

export interface CancelResult {
  readonly status: number;
  readonly body: Readonly<Record<string, unknown>>;
}

/**
 * Safe cancellation. n8n's stop workflow asks for `drain`, `grace_seconds` and
 * `rollback_partial_writes`; this service performs the STATE TRANSITION only and
 * says so, because there is no worker process to drain and no write journal to roll
 * back. Reporting those as done would be a lie in the one place an operator is
 * least able to check it.
 */
export async function cancelTask(services: Services, body: unknown): Promise<CancelResult> {
  const record = body === null || typeof body !== 'object' ? {} : (body as Record<string, unknown>);
  const taskId = typeof record.task_id === 'string' ? record.task_id : null;
  if (taskId === null) {
    return { status: 400, body: Object.freeze({ ok: false, reason: 'task_id is required' }) };
  }
  const task = await services.tasks.getTask(taskId);
  if (task === undefined) {
    return { status: 404, body: Object.freeze({ ok: false, reason: 'task not found' }) };
  }
  if (!isLegalTransition(task.state, 'cancelled')) {
    return {
      status: 409,
      body: Object.freeze({
        ok: false,
        reason: `illegal task transition "${task.state}" -> "cancelled": not present in LEGAL_TRANSITIONS`,
        state: task.state,
      }),
    };
  }

  const moved = await services.tasks.transition(taskId, 'cancelled', {
    actor: actorFrom(body, 'operator'),
    reason: reasonFrom(body, 'cancelled by emergency stop'),
    expectedFrom: task.state,
  });

  return {
    status: 200,
    body: Object.freeze({
      ok: true,
      task_id: taskId,
      from: moved.from,
      to: moved.to,
      drained: false,
      rollback_performed: false,
      note: 'state transition only: no worker process exists in this build to drain, and no write journal exists to roll back',
    }),
  };
}

/**
 * n8n's health monitor asks this service to restart a component. It has no
 * container-control capability — no Docker socket, no orchestrator credential —
 * so it refuses instead of returning a success that never happened.
 */
export function refuseRestart(services: Services, body: unknown): Readonly<Record<string, unknown>> {
  const record = body === null || typeof body !== 'object' ? {} : (body as Record<string, unknown>);
  const component = typeof record.component === 'string' ? record.component.slice(0, 64) : 'unknown';
  services.log({ level: 'warn', event: 'restart_refused', detail: component });
  return Object.freeze({
    ok: false,
    restarted: false,
    component,
    reason:
      'task-service has no container-control capability in this build (no Docker socket, no orchestrator credential); no restart was attempted',
  });
}

/**
 * The reliability health aggregate.
 *
 * `endpoints` is required since blocker B-18: there is no shared-host fallback, so a
 * component whose base URL is unset reports critical NAMING the environment variable
 * instead of silently probing loopback or dropping out of the report. The endpoints are
 * resolved once in config.ts with every other environment read — this handler touches no
 * process.env of its own.
 */
export async function healthReport(services: Services): Promise<HealthReport> {
  return runHealthChecks({
    clock: services.msClock,
    timer: services.timer,
    fetch: services.fetch,
    sql: services.client,
    hostMetrics: services.hostMetrics,
    endpoints: services.endpoints,
    newId: () => services.ids.next(),
  });
}

/** Liveness only. Deliberately does not depend on peers: this is the container probe. */
export async function liveness(services: Services): Promise<Readonly<Record<string, unknown>>> {
  const row = await services.client.get<{ ok: number }>('SELECT 1 AS ok');
  return Object.freeze({
    ok: row !== undefined && Number(row.ok) === 1,
    service: 'task-service',
    state_backend: services.config.databaseBackend,
    stopped: (await readStopFlag(services.client)).stopped,
  });
}

/**
 * The database probe n8n's health monitor calls at `/internal/health/postgres`.
 * The path name comes from the caller; the ANSWER states which backend actually
 * responded, so a green check can never be misread as "Postgres is up".
 */
export async function databaseProbe(services: Services): Promise<Readonly<Record<string, unknown>>> {
  const row = await services.client.get<{ ok: number }>('SELECT 1 AS ok');
  const healthy = row !== undefined && Number(row.ok) === 1;
  return Object.freeze({
    ok: healthy,
    backend: services.config.databaseBackend,
    note: 'this build runs the synchronous AsyncSqlClient on SQLite; no PostgreSQL connection exists (blocker B-10)',
  });
}

const TASK_STATE_SUMMARY_SQL =
  'SELECT state, COUNT(*) AS n FROM tasks GROUP BY state ORDER BY state';

/** Read-only operator summary. Always answerable, stopped or not. */
export async function statusReport(services: Services): Promise<Readonly<Record<string, unknown>>> {
  const flag = await readStopFlag(services.client);
  const states = await services.client.all<{ state: string; n: number }>(TASK_STATE_SUMMARY_SQL);
  const byState: Record<string, number> = {};
  for (const row of states) byState[row.state] = Number(row.n);
  const integration = await services.integrations.get('task-service');

  return Object.freeze({
    service: 'task-service',
    config: describeConfig(services.config),
    emergency_stop: Object.freeze({
      stopped: flag.stopped,
      actor: flag.actor,
      reason: flag.reason,
      updated_at: flag.updated_at,
      marked_for_cancellation: (await listCancellationMarks(services.client, 'marked')).length,
    }),
    tasks_by_state: Object.freeze(byState),
    spend: await readSpendWindows(services.client, services.clock),
    dead_letters_unresolved: (await services.deadLetters.listUnresolved()).length,
    integration_classification: integration === undefined ? 'not_implemented' : integration.classification,
  });
}

export async function costReport(services: Services): Promise<Readonly<Record<string, unknown>>> {
  const report = await buildCostReport(services.client, services.clock, {
    routine_task_target_usd: BUDGET.ROUTINE_TASK_TARGET_USD,
    heavy_task_target_usd: BUDGET.HEAVY_TASK_TARGET_USD,
    daily_warning_usd: BUDGET.DAILY_WARNING_USD,
    monthly_warning_usd: BUDGET.MONTHLY_WARNING_USD,
    monthly_hard_stop_usd: BUDGET.MONTHLY_HARD_STOP_USD,
  });
  return Object.freeze({ ...report });
}
