/**
 * Component and host health checks. Owner: Team I (I1).
 *
 * Design rules:
 *  - every check runs in parallel and is individually timed out, so one hung
 *    dependency can never hang the aggregate report;
 *  - all I/O is injected (fetch-like function, AsyncSqlClient, host metric reader) so
 *    the suite needs no network, no database server and no real sleeping;
 *  - thresholds are named constants, never inline numbers;
 *  - every HTTP component carries its OWN base URL (blocker B-18). See
 *    ./health-endpoints.ts for why a single shared host was actively misleading.
 *    postgres is not an HTTP target: its per-component endpoint is the injected
 *    AsyncSqlClient, which the caller builds from DATABASE_URL and which never shared
 *    the old `host` field.
 */

import type { EventEnvelope } from '../contracts/events.ts';
import type { AsyncSqlClient } from '../contracts/sql.ts';
import { createEvent, RELIABILITY_ACTORS } from './event.ts';
import type { HealthEndpoints, HttpComponentName } from './health-endpoints.ts';
import { buildProbeUrl, resolveEndpoint } from './health-endpoints.ts';
import type { Clock, TimerFactory } from './timing.ts';
import { isTimeoutError, withTimeout } from './timing.ts';

export * from './health-endpoints.ts';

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
  readonly sql: AsyncSqlClient | null;
  readonly hostMetrics: () => Promise<HostMetrics>;
  /**
   * One base URL per HTTP component. Required: there is no shared-host fallback, and a
   * component whose URL is missing or malformed is reported critical rather than skipped.
   * Use `loopbackEndpoints()` for an all-on-one-box deployment or `resolveHealthEndpoints(env)`
   * to read LITELLM_BASE_URL / N8N_BASE_URL / OPENCLAW_BASE_URL / TASK_SERVICE_BASE_URL.
   */
  readonly endpoints: HealthEndpoints;
  readonly timeout_ms?: number;
  readonly newId?: () => string;
}

interface HttpTarget {
  readonly name: HttpComponentName;
  readonly path: string;
}

/**
 * The health path probed on each HTTP component. There is deliberately no port here — the
 * port is part of the per-component base URL, and two sources of truth for "where is this
 * component" is what produced B-18 in the first place.
 *
 * litellm uses `/health/liveliness`, NOT bare `/health`. Team B established from LiteLLM's
 * documentation that `/health/liveliness` and `/health/readiness` are unauthenticated and
 * free, while bare `/health` requires a master key AND fires a live call against every
 * configured model — a probe on a schedule would spend real money and real rate limit on
 * every poll. Bare `/health` must never be used as a probe path.
 */
export const HTTP_TARGETS: readonly HttpTarget[] = Object.freeze([
  { name: 'litellm', path: '/health/liveliness' },
  { name: 'n8n', path: '/healthz' },
  { name: 'openclaw', path: '/health' },
  { name: 'task-service', path: '/health' },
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
  const endpoint = resolveEndpoint(target.name, deps.endpoints);
  if (!endpoint.ok) {
    // Fail loud. No probe was attempted, so latency is 0 and there is no status code —
    // but the component still appears in the report, carrying the configuration fault.
    return component(target.name, 'critical', endpoint.reason, 0);
  }
  const startedAt = deps.clock();
  const res = await deps.fetch(buildProbeUrl(endpoint.base, target.path), { method: 'GET' });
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
    return component('postgres', 'critical', 'no AsyncSqlClient supplied to the probe', 0);
  }
  const row = await deps.sql.get<{ ok: number }>('SELECT 1 AS ok');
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
