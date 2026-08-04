/**
 * Component and host health checks. Owner: Team I (I1).
 *
 * Design rules:
 *  - every check runs in parallel and is individually timed out, so one hung
 *    dependency can never hang the aggregate report;
 *  - all I/O is injected (fetch-like function, SqlClient, host metric reader) so
 *    the suite needs no network, no database server and no real sleeping;
 *  - thresholds are named constants, never inline numbers.
 */

import type { EventEnvelope } from '../contracts/events.ts';
import type { SqlClient } from '../contracts/sql.ts';
import { SERVICE_PORTS } from '../contracts/sql.ts';
import { createEvent, RELIABILITY_ACTORS } from './event.ts';
import type { Clock, TimerFactory } from './timing.ts';
import { isTimeoutError, withTimeout } from './timing.ts';

export const HEALTH_STATUSES = ['healthy', 'degraded', 'critical'] as const;
export type HealthStatus = (typeof HEALTH_STATUSES)[number];

export const COMPONENTS = [
  'postgres',
  'litellm',
  'n8n',
  'openclaw',
  'task-service',
  'disk',
  'ram',
  'queue-depth',
] as const;
export type ComponentName = (typeof COMPONENTS)[number];

/** Per-check timeout. A check slower than this is reported critical, not awaited. */
export const CHECK_TIMEOUT_MS = 3_000;

export const DISK_WARN_PCT = 80;
export const DISK_CRITICAL_PCT = 90;
export const RAM_WARN_PCT = 85;
export const RAM_CRITICAL_PCT = 95;
export const QUEUE_DEPTH_WARN = 20;
export const QUEUE_DEPTH_CRITICAL = 50;
/** HTTP latency above this is reported degraded even when the status code is 200. */
export const SLOW_RESPONSE_WARN_MS = 1_500;

export interface ComponentHealth {
  readonly name: ComponentName;
  readonly status: HealthStatus;
  readonly detail: string;
  readonly latency_ms: number;
  readonly measured_value: number | null;
}

export interface HealthReport {
  readonly overall: HealthStatus;
  readonly checked_at: string;
  readonly components: readonly ComponentHealth[];
  readonly unhealthy: readonly ComponentName[];
}

export interface HostMetrics {
  readonly disk_used_pct: number;
  readonly ram_used_pct: number;
  readonly queue_depth: number;
}

/** Minimal shape of global fetch that this module relies on. */
export type FetchLike = (
  url: string,
  init?: { readonly method?: string; readonly signal?: AbortSignal },
) => Promise<{ readonly ok: boolean; readonly status: number }>;

export interface HealthDeps {
  readonly clock: Clock;
  readonly timer: TimerFactory;
  readonly fetch: FetchLike;
  /** Null when the database is intentionally out of scope for this probe. */
  readonly sql: SqlClient | null;
  readonly hostMetrics: () => Promise<HostMetrics>;
  readonly host?: string;
  readonly timeout_ms?: number;
  readonly newId?: () => string;
}

interface HttpTarget {
  readonly name: ComponentName;
  readonly port: number;
  readonly path: string;
}

/** HTTP health endpoints. Ports come from the frozen SERVICE_PORTS contract. */
export const HTTP_TARGETS: readonly HttpTarget[] = Object.freeze([
  { name: 'litellm', port: SERVICE_PORTS.litellm, path: '/health/liveliness' },
  { name: 'n8n', port: SERVICE_PORTS.n8n, path: '/healthz' },
  { name: 'openclaw', port: SERVICE_PORTS.openclaw, path: '/health' },
  { name: 'task-service', port: SERVICE_PORTS.task_service, path: '/health' },
]);

function component(
  name: ComponentName,
  status: HealthStatus,
  detail: string,
  latencyMs: number,
  measured: number | null = null,
): ComponentHealth {
  return Object.freeze({ name, status, detail, latency_ms: latencyMs, measured_value: measured });
}

/** Threshold helper shared by disk / ram / queue-depth so the rules stay in one place. */
export function classifyThreshold(
  value: number,
  warnAt: number,
  criticalAt: number,
): HealthStatus {
  if (value >= criticalAt) return 'critical';
  if (value >= warnAt) return 'degraded';
  return 'healthy';
}

export function aggregate(components: readonly ComponentHealth[]): HealthStatus {
  if (components.some((c) => c.status === 'critical')) return 'critical';
  if (components.some((c) => c.status === 'degraded')) return 'degraded';
  return 'healthy';
}

async function timed(
  name: ComponentName,
  deps: HealthDeps,
  work: () => Promise<ComponentHealth>,
): Promise<ComponentHealth> {
  const timeoutMs = deps.timeout_ms ?? CHECK_TIMEOUT_MS;
  const startedAt = deps.clock();
  try {
    return await withTimeout(work(), timeoutMs, `health:${name}`, deps.timer);
  } catch (error) {
    const latency = deps.clock() - startedAt;
    if (isTimeoutError(error)) {
      return component(name, 'critical', `no response within ${timeoutMs}ms`, latency);
    }
    const msg = error instanceof Error ? error.message : String(error);
    return component(name, 'critical', `check threw: ${msg}`, latency);
  }
}

async function checkHttp(target: HttpTarget, deps: HealthDeps): Promise<ComponentHealth> {
  const host = deps.host ?? '127.0.0.1';
  const startedAt = deps.clock();
  const res = await deps.fetch(`http://${host}:${target.port}${target.path}`, { method: 'GET' });
  const latency = deps.clock() - startedAt;
  if (!res.ok) {
    return component(target.name, 'critical', `HTTP ${res.status}`, latency, res.status);
  }
  if (latency >= SLOW_RESPONSE_WARN_MS) {
    return component(
      target.name,
      'degraded',
      `HTTP ${res.status} but slow (${latency}ms >= ${SLOW_RESPONSE_WARN_MS}ms)`,
      latency,
      res.status,
    );
  }
  return component(target.name, 'healthy', `HTTP ${res.status}`, latency, res.status);
}

async function checkPostgres(deps: HealthDeps): Promise<ComponentHealth> {
  const startedAt = deps.clock();
  if (deps.sql === null) {
    return component('postgres', 'critical', 'no SqlClient supplied to the probe', 0);
  }
  const row = deps.sql.get<{ ok: number }>('SELECT 1 AS ok');
  const latency = deps.clock() - startedAt;
  if (row === undefined || Number(row.ok) !== 1) {
    return component('postgres', 'critical', 'SELECT 1 did not return 1', latency);
  }
  return component('postgres', 'healthy', 'SELECT 1 ok', latency);
}

async function checkHost(deps: HealthDeps): Promise<readonly ComponentHealth[]> {
  const startedAt = deps.clock();
  const m = await deps.hostMetrics();
  const latency = deps.clock() - startedAt;
  const disk = classifyThreshold(m.disk_used_pct, DISK_WARN_PCT, DISK_CRITICAL_PCT);
  const ram = classifyThreshold(m.ram_used_pct, RAM_WARN_PCT, RAM_CRITICAL_PCT);
  const queue = classifyThreshold(m.queue_depth, QUEUE_DEPTH_WARN, QUEUE_DEPTH_CRITICAL);
  return Object.freeze([
    component(
      'disk',
      disk,
      `disk ${m.disk_used_pct}% used (warn ${DISK_WARN_PCT}%, critical ${DISK_CRITICAL_PCT}%)`,
      latency,
      m.disk_used_pct,
    ),
    component(
      'ram',
      ram,
      `ram ${m.ram_used_pct}% used (warn ${RAM_WARN_PCT}%, critical ${RAM_CRITICAL_PCT}%)`,
      latency,
      m.ram_used_pct,
    ),
    component(
      'queue-depth',
      queue,
      `queue depth ${m.queue_depth} (warn ${QUEUE_DEPTH_WARN}, critical ${QUEUE_DEPTH_CRITICAL})`,
      latency,
      m.queue_depth,
    ),
  ]);
}

const HOST_GROUP: readonly ComponentName[] = Object.freeze(['disk', 'ram', 'queue-depth']);

function hostFailure(detail: string, latency: number): readonly ComponentHealth[] {
  return HOST_GROUP.map((n) => component(n, 'critical', detail, latency));
}

/**
 * Runs every check in parallel and aggregates. Always resolves — a hung or throwing
 * check becomes a critical component, never an unresolved promise.
 */
export async function runHealthChecks(deps: HealthDeps): Promise<HealthReport> {
  const timeoutMs = deps.timeout_ms ?? CHECK_TIMEOUT_MS;
  const startedAt = deps.clock();

  const hostProbe = withTimeout(checkHost(deps), timeoutMs, 'health:host', deps.timer).catch(
    (error: unknown) => {
      const latency = deps.clock() - startedAt;
      const detail = isTimeoutError(error)
        ? `host metrics did not respond within ${timeoutMs}ms`
        : `host metrics threw: ${error instanceof Error ? error.message : String(error)}`;
      return hostFailure(detail, latency);
    },
  );

  const settled = await Promise.all([
    timed('postgres', deps, () => checkPostgres(deps)),
    ...HTTP_TARGETS.map((t) => timed(t.name, deps, () => checkHttp(t, deps))),
    hostProbe,
  ]);

  const components: ComponentHealth[] = [];
  for (const entry of settled) {
    if (Array.isArray(entry)) components.push(...entry);
    else components.push(entry as ComponentHealth);
  }

  const frozen = Object.freeze([...components]);
  return Object.freeze({
    overall: aggregate(frozen),
    checked_at: new Date(deps.clock()).toISOString(),
    components: frozen,
    unhealthy: Object.freeze(frozen.filter((c) => c.status !== 'healthy').map((c) => c.name)),
  });
}

/** Wraps a report in the frozen EventEnvelope shape as a `health.check` event. */
export function healthCheckEvent(
  report: HealthReport,
  deps: { readonly clock: Clock; readonly newId?: () => string },
): EventEnvelope<HealthReport> {
  return createEvent<HealthReport>(
    {
      type: 'health.check',
      idempotency_key: `health.check:${report.checked_at}`,
      task_id: null,
      actor: RELIABILITY_ACTORS.health,
      payload: report,
    },
    deps,
  );
}
