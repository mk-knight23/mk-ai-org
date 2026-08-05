import test from 'node:test';
import assert from 'node:assert/strict';

import { EVENT_TYPES } from '../contracts/events.ts';
import { SERVICE_PORTS } from '../contracts/sql.ts';
import {
  aggregate,
  CHECK_TIMEOUT_MS,
  classifyThreshold,
  COMPONENTS,
  DISK_CRITICAL_PCT,
  DISK_WARN_PCT,
  healthCheckEvent,
  HTTP_TARGETS,
  loopbackEndpoints,
  QUEUE_DEPTH_CRITICAL,
  QUEUE_DEPTH_WARN,
  RAM_CRITICAL_PCT,
  RAM_WARN_PCT,
  runHealthChecks,
  SLOW_RESPONSE_WARN_MS,
} from './health.ts';
import type { FetchLike, HealthDeps, HostMetrics } from './health.ts';
import { createAsyncSqliteClient } from './async-sqlite-client.ts';
import { immediateTimer, manualClock, neverTimer, sequentialIds } from './fakes.ts';
import { hang } from './timing.ts';

const HEALTHY_HOST: HostMetrics = Object.freeze({
  disk_used_pct: 41,
  ram_used_pct: 52,
  queue_depth: 3,
});

function okFetch(): { readonly fetch: FetchLike; readonly urls: readonly string[] } {
  const urls: string[] = [];
  const fetch: FetchLike = async (url) => {
    urls.push(url);
    return { ok: true, status: 200 };
  };
  return { fetch, urls };
}

function baseDeps(over: Partial<HealthDeps> = {}): HealthDeps {
  const clock = manualClock(1_700_000_000_000);
  const sql = createAsyncSqliteClient(':memory:');
  return {
    clock: clock.now,
    timer: neverTimer,
    fetch: okFetch().fetch,
    sql,
    hostMetrics: async () => HEALTHY_HOST,
    endpoints: loopbackEndpoints(),
    timeout_ms: 250,
    ...over,
  };
}

test('threshold classification uses the named constants', async () => {
  assert.equal(classifyThreshold(DISK_WARN_PCT - 1, DISK_WARN_PCT, DISK_CRITICAL_PCT), 'healthy');
  assert.equal(classifyThreshold(DISK_WARN_PCT, DISK_WARN_PCT, DISK_CRITICAL_PCT), 'degraded');
  assert.equal(classifyThreshold(DISK_CRITICAL_PCT, DISK_WARN_PCT, DISK_CRITICAL_PCT), 'critical');
  assert.equal(classifyThreshold(RAM_CRITICAL_PCT, RAM_WARN_PCT, RAM_CRITICAL_PCT), 'critical');
  assert.equal(classifyThreshold(QUEUE_DEPTH_WARN, QUEUE_DEPTH_WARN, QUEUE_DEPTH_CRITICAL), 'degraded');
});

test('aggregate is critical-dominant then degraded-dominant', async () => {
  const c = (status: 'healthy' | 'degraded' | 'critical') =>
    ({ name: 'disk' as const, status, detail: '', latency_ms: 0, measured_value: null });
  assert.equal(aggregate([c('healthy'), c('healthy')]), 'healthy');
  assert.equal(aggregate([c('healthy'), c('degraded')]), 'degraded');
  assert.equal(aggregate([c('degraded'), c('critical')]), 'critical');
});

test('all components healthy yields an overall healthy report', async (t) => {
  const deps = baseDeps();
  t.after(() => deps.sql?.close());
  const report = await runHealthChecks(deps);

  assert.equal(report.overall, 'healthy');
  assert.deepEqual([...report.unhealthy], []);
  assert.equal(report.components.length, COMPONENTS.length);
  const names = report.components.map((c) => c.name).sort();
  assert.deepEqual(names, [...COMPONENTS].sort());
});

test('HTTP checks target the ports from the frozen SERVICE_PORTS contract', async (t) => {
  const f = okFetch();
  const deps = baseDeps({ fetch: f.fetch, endpoints: loopbackEndpoints('127.0.0.1') });
  t.after(() => deps.sql?.close());
  await runHealthChecks(deps);

  assert.deepEqual(
    [...f.urls],
    [
      `http://127.0.0.1:${SERVICE_PORTS.litellm}/health/liveliness`,
      `http://127.0.0.1:${SERVICE_PORTS.n8n}/healthz`,
      `http://127.0.0.1:${SERVICE_PORTS.openclaw}/health`,
      `http://127.0.0.1:${SERVICE_PORTS.task_service}/health`,
    ],
  );
  assert.equal(HTTP_TARGETS.length, 4);
});

test('a single hung check does NOT hang the aggregate', async (t) => {
  // n8n never answers; the injected immediate timer makes its per-check timeout fire
  // at once, so the whole report still resolves with n8n marked critical.
  const fetch: FetchLike = async (url) => {
    if (url.includes(`:${SERVICE_PORTS.n8n}`)) return hang();
    return { ok: true, status: 200 };
  };
  const deps = baseDeps({ fetch, timer: immediateTimer, timeout_ms: CHECK_TIMEOUT_MS });
  t.after(() => deps.sql?.close());

  const report = await runHealthChecks(deps);
  const n8n = report.components.find((c) => c.name === 'n8n');
  assert.equal(n8n?.status, 'critical');
  assert.equal(n8n?.detail, `no response within ${CHECK_TIMEOUT_MS}ms`);
  assert.equal(report.overall, 'critical');
  // Every other component still reported normally: one hang did not poison the batch.
  assert.equal(report.components.find((c) => c.name === 'litellm')?.status, 'healthy');
  assert.equal(report.components.find((c) => c.name === 'disk')?.status, 'healthy');
  assert.deepEqual([...report.unhealthy], ['n8n']);
});

test('a hung host-metrics reader marks all three host components critical', async (t) => {
  const deps = baseDeps({
    hostMetrics: async () => hang<HostMetrics>(),
    timer: immediateTimer,
    timeout_ms: 500,
  });
  t.after(() => deps.sql?.close());

  const report = await runHealthChecks(deps);
  for (const name of ['disk', 'ram', 'queue-depth'] as const) {
    const c = report.components.find((x) => x.name === name);
    assert.equal(c?.status, 'critical');
    assert.match(c?.detail ?? '', /host metrics did not respond within 500ms/);
  }
  assert.equal(report.overall, 'critical');
});

test('a non-2xx HTTP response is critical and carries the status code', async (t) => {
  const fetch: FetchLike = async (url) =>
    url.includes(`:${SERVICE_PORTS.openclaw}`) ? { ok: false, status: 502 } : { ok: true, status: 200 };
  const deps = baseDeps({ fetch });
  t.after(() => deps.sql?.close());

  const report = await runHealthChecks(deps);
  const oc = report.components.find((c) => c.name === 'openclaw');
  assert.equal(oc?.status, 'critical');
  assert.equal(oc?.detail, 'HTTP 502');
  assert.equal(oc?.measured_value, 502);
});

test('a throwing check becomes critical rather than rejecting the report', async (t) => {
  const fetch: FetchLike = async (url) => {
    if (url.includes(`:${SERVICE_PORTS.litellm}`)) throw new Error('ECONNREFUSED');
    return { ok: true, status: 200 };
  };
  const deps = baseDeps({ fetch });
  t.after(() => deps.sql?.close());

  const report = await runHealthChecks(deps);
  const c = report.components.find((x) => x.name === 'litellm');
  assert.equal(c?.status, 'critical');
  assert.match(c?.detail ?? '', /check threw: ECONNREFUSED/);
});

test('a slow-but-successful response is degraded, not critical', async (t) => {
  const clock = manualClock(0);
  const fetch: FetchLike = async (url) => {
    if (url.includes(`:${SERVICE_PORTS.task_service}`)) clock.advance(SLOW_RESPONSE_WARN_MS + 10);
    return { ok: true, status: 200 };
  };
  const deps = baseDeps({ clock: clock.now, fetch });
  t.after(() => deps.sql?.close());

  const report = await runHealthChecks(deps);
  const ts = report.components.find((c) => c.name === 'task-service');
  assert.equal(ts?.status, 'degraded');
  assert.match(ts?.detail ?? '', /but slow/);
  assert.equal(report.overall, 'degraded');
});

test('host thresholds drive degraded and critical states', async (t) => {
  const degraded = baseDeps({
    hostMetrics: async () => ({ disk_used_pct: DISK_WARN_PCT, ram_used_pct: 10, queue_depth: 1 }),
  });
  t.after(() => degraded.sql?.close());
  const r1 = await runHealthChecks(degraded);
  assert.equal(r1.overall, 'degraded');
  assert.deepEqual([...r1.unhealthy], ['disk']);

  const critical = baseDeps({
    hostMetrics: async () => ({
      disk_used_pct: DISK_CRITICAL_PCT + 1,
      ram_used_pct: RAM_CRITICAL_PCT,
      queue_depth: QUEUE_DEPTH_CRITICAL,
    }),
  });
  t.after(() => critical.sql?.close());
  const r2 = await runHealthChecks(critical);
  assert.equal(r2.overall, 'critical');
  assert.deepEqual([...r2.unhealthy], ['disk', 'ram', 'queue-depth']);
});

test('postgres check fails closed when no AsyncSqlClient is supplied', async () => {
  const deps = baseDeps({ sql: null });
  const report = await runHealthChecks(deps);
  const pg = report.components.find((c) => c.name === 'postgres');
  assert.equal(pg?.status, 'critical');
  assert.equal(pg?.detail, 'no AsyncSqlClient supplied to the probe');
});

test('postgres check passes against a real SELECT 1', async (t) => {
  const deps = baseDeps();
  t.after(() => deps.sql?.close());
  const report = await runHealthChecks(deps);
  const pg = report.components.find((c) => c.name === 'postgres');
  assert.equal(pg?.status, 'healthy');
  assert.equal(pg?.detail, 'SELECT 1 ok');
});

test('health.check event matches the frozen envelope contract', async (t) => {
  const clock = manualClock(1_700_000_000_000);
  const deps = baseDeps({ clock: clock.now });
  t.after(() => deps.sql?.close());
  const report = await runHealthChecks(deps);
  const evt = healthCheckEvent(report, { clock: clock.now, newId: sequentialIds('evt') });

  assert.ok(EVENT_TYPES.includes(evt.type));
  assert.equal(evt.type, 'health.check');
  assert.equal(evt.id, 'evt-1');
  assert.equal(evt.task_id, null);
  assert.equal(evt.actor, 'reliability.health');
  assert.equal(evt.occurred_at, new Date(1_700_000_000_000).toISOString());
  assert.equal(evt.idempotency_key, `health.check:${report.checked_at}`);
  assert.equal(evt.payload.overall, 'healthy');
  assert.deepEqual(Object.keys(evt).sort(), [
    'actor',
    'id',
    'idempotency_key',
    'occurred_at',
    'payload',
    'task_id',
    'type',
  ]);
});

test('reports are frozen', async (t) => {
  const deps = baseDeps();
  t.after(() => deps.sql?.close());
  const report = await runHealthChecks(deps);
  assert.throws(() => {
    (report as { overall: string }).overall = 'healthy';
  }, TypeError);
});
