/**
 * Per-component health endpoint tests — the B-18 regression suite.
 *
 * Split out of health.test.ts so neither file crosses the 400-line limit, and so the
 * test layout mirrors the source layout (health.ts / health-endpoints.ts).
 *
 * The defect: runHealthChecks took ONE host for every component, so inside compose the
 * litellm, n8n and openclaw probes all hit 127.0.0.1 and reported critical while the
 * services were healthy. These tests assert the URLs the injected transport actually
 * received, not just the aggregate verdict.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { SERVICE_PORTS } from '../contracts/sql.ts';
import {
  buildProbeUrl,
  COMPONENTS,
  ENDPOINT_ENV_VARS,
  HTTP_COMPONENTS,
  HTTP_TARGETS,
  loopbackEndpoints,
  resolveEndpoint,
  resolveHealthEndpoints,
  runHealthChecks,
} from './health.ts';
import type { FetchLike, HealthDeps, HealthEndpoints, HostMetrics } from './health.ts';
import { createAsyncSqliteClient } from './async-sqlite-client.ts';
import { manualClock, neverTimer } from './fakes.ts';

const HEALTHY_HOST: HostMetrics = Object.freeze({
  disk_used_pct: 41,
  ram_used_pct: 52,
  queue_depth: 3,
});

/** Records every URL the probes ask for. All assertions below read this. */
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
  return {
    clock: clock.now,
    timer: neverTimer,
    fetch: okFetch().fetch,
    sql: createAsyncSqliteClient(':memory:'),
    hostMetrics: async () => HEALTHY_HOST,
    endpoints: loopbackEndpoints(),
    timeout_ms: 250,
    ...over,
  };
}

// ---------------------------------------------------------------------------
// B-18: one base URL PER COMPONENT, no shared host, no silent default.
// ---------------------------------------------------------------------------

/**
 * Four genuinely different hosts AND four ports that are deliberately NOT the
 * SERVICE_PORTS values, so a regression back to `http://${host}:${SERVICE_PORTS.x}`
 * fails on both the hostname and the port. task-service also carries a path prefix.
 */
const DISTINCT_ENDPOINTS: HealthEndpoints = Object.freeze({
  litellm: 'http://gateway.internal:19001',
  n8n: 'http://automation.internal:19002',
  openclaw: 'https://openclaw.internal:19003',
  'task-service': 'http://tasks.internal:19004/api',
});

test('B-18: each component is probed with ITS OWN base URL, not one shared host', async (t) => {
  const f = okFetch();
  const deps = baseDeps({ fetch: f.fetch, endpoints: DISTINCT_ENDPOINTS });
  t.after(() => deps.sql?.close());

  const report = await runHealthChecks(deps);

  // The actual regression guard: assert the URLs the transport received.
  assert.deepEqual(
    [...f.urls],
    [
      'http://gateway.internal:19001/health/liveliness',
      'http://automation.internal:19002/healthz',
      'https://openclaw.internal:19003/health',
      'http://tasks.internal:19004/api/health',
    ],
  );
  // Order-independent restatement: every configured base was used exactly once, and
  // nothing was probed on loopback.
  for (const name of HTTP_COMPONENTS) {
    const base = DISTINCT_ENDPOINTS[name] as string;
    assert.equal(
      f.urls.filter((u) => u.startsWith(base)).length,
      1,
      `${name} was not probed at its own base URL`,
    );
  }
  assert.equal(f.urls.filter((u) => u.includes('127.0.0.1')).length, 0);
  assert.equal(report.overall, 'healthy');
});

test('B-18: a per-host failure is attributed to the component that owns that host', async (t) => {
  // Only openclaw's host is broken. If every probe shared one host this could not be
  // expressed at all — which is exactly why the old shape reported everything critical.
  const fetch: FetchLike = async (url) =>
    url.startsWith('https://openclaw.internal:19003')
      ? { ok: false, status: 503 }
      : { ok: true, status: 200 };
  const deps = baseDeps({ fetch, endpoints: DISTINCT_ENDPOINTS });
  t.after(() => deps.sql?.close());

  const report = await runHealthChecks(deps);
  assert.deepEqual([...report.unhealthy], ['openclaw']);
  assert.equal(report.components.find((c) => c.name === 'openclaw')?.detail, 'HTTP 503');
  assert.equal(report.components.find((c) => c.name === 'litellm')?.status, 'healthy');
  assert.equal(report.components.find((c) => c.name === 'n8n')?.status, 'healthy');
  assert.equal(report.components.find((c) => c.name === 'task-service')?.status, 'healthy');
});

test('a missing URL makes that component critical and names the missing env var', async (t) => {
  const f = okFetch();
  const deps = baseDeps({
    fetch: f.fetch,
    endpoints: Object.freeze({ ...loopbackEndpoints(), n8n: undefined }),
  });
  t.after(() => deps.sql?.close());

  const report = await runHealthChecks(deps);
  const n8n = report.components.find((c) => c.name === 'n8n');
  assert.equal(n8n?.status, 'critical');
  assert.match(n8n?.detail ?? '', /N8N_BASE_URL/);
  assert.match(n8n?.detail ?? '', /not configured/);

  // Not skipped: the component is still in the report and still in `unhealthy`.
  assert.equal(report.components.length, COMPONENTS.length);
  assert.deepEqual([...report.unhealthy], ['n8n']);
  assert.equal(report.overall, 'critical');

  // And no fallback probe was attempted on any default host.
  assert.equal(f.urls.filter((u) => u.includes(`:${SERVICE_PORTS.n8n}`)).length, 0);
  assert.equal(f.urls.length, HTTP_TARGETS.length - 1);
});

test('an empty or whitespace-only URL is treated as missing, not as a valid base', async () => {
  for (const raw of ['', '   ', '\t\n']) {
    const resolution = resolveEndpoint('litellm', {
      ...loopbackEndpoints(),
      litellm: raw,
    });
    assert.equal(resolution.ok, false);
    assert.match(resolution.ok ? '' : resolution.reason, /LITELLM_BASE_URL is unset or empty/);
  }
});

test('a malformed URL is critical and names the env var, and is never probed', async (t) => {
  const f = okFetch();
  const deps = baseDeps({
    fetch: f.fetch,
    endpoints: Object.freeze({ ...loopbackEndpoints(), openclaw: 'openclaw:8787' }),
  });
  t.after(() => deps.sql?.close());

  const report = await runHealthChecks(deps);
  const oc = report.components.find((c) => c.name === 'openclaw');
  assert.equal(oc?.status, 'critical');
  assert.match(oc?.detail ?? '', /OPENCLAW_BASE_URL/);
  // `openclaw:8787` parses as a URL whose scheme is `openclaw:` — a very common
  // host:port-without-scheme mistake, and still not something we will probe.
  assert.match(oc?.detail ?? '', /must be http: or https:/);
  assert.equal(f.urls.filter((u) => u.includes('openclaw')).length, 0);

  // A value the URL parser cannot make sense of at all is refused the same way.
  const unparseable = resolveEndpoint('openclaw', {
    ...loopbackEndpoints(),
    openclaw: 'not a valid url',
  });
  assert.equal(unparseable.ok, false);
  assert.match(
    unparseable.ok ? '' : unparseable.reason,
    /OPENCLAW_BASE_URL is not a valid absolute URL/,
  );
});

test('a non-http scheme and an embedded credential are both refused', async () => {
  const wrongScheme = resolveEndpoint('n8n', { ...loopbackEndpoints(), n8n: 'ftp://n8n:5678' });
  assert.equal(wrongScheme.ok, false);
  assert.match(wrongScheme.ok ? '' : wrongScheme.reason, /must be http: or https:, got ftp:/);

  // Composed at runtime so no credential-shaped literal is ever committed.
  const user = ['op', 'erator'].join('');
  const pass = ['pw', Date.now().toString(36)].join('-');
  const withCreds = resolveEndpoint('litellm', {
    ...loopbackEndpoints(),
    litellm: `http://${user}:${pass}@gateway.internal:19001`,
  });
  assert.equal(withCreds.ok, false);
  assert.match(withCreds.ok ? '' : withCreds.reason, /must not embed credentials/);
  // The reason names the configuration but never echoes the value.
  assert.equal((withCreds.ok ? '' : withCreds.reason).includes(pass), false);
});

test('with NO endpoints at all every HTTP component is critical and nothing is probed', async (t) => {
  // The load-bearing anti-regression: absent configuration must not quietly become loopback.
  const f = okFetch();
  const deps = baseDeps({ fetch: f.fetch, endpoints: undefined as unknown as HealthEndpoints });
  t.after(() => deps.sql?.close());

  const report = await runHealthChecks(deps);
  assert.equal(f.urls.length, 0, 'a probe was attempted without any configured endpoint');
  for (const name of HTTP_COMPONENTS) {
    const c = report.components.find((x) => x.name === name);
    assert.equal(c?.status, 'critical', `${name} was not reported critical`);
    assert.match(c?.detail ?? '', new RegExp(ENDPOINT_ENV_VARS[name]));
  }
  // Host and database checks are unaffected: a config fault is not a blackout.
  assert.equal(report.components.length, COMPONENTS.length);
  assert.equal(report.components.find((c) => c.name === 'disk')?.status, 'healthy');
  assert.equal(report.components.find((c) => c.name === 'postgres')?.status, 'healthy');
});

test('a trailing slash on the base URL does not double the separator', async () => {
  const resolution = resolveEndpoint('litellm', {
    ...loopbackEndpoints(),
    litellm: 'http://gateway.internal:19001///',
  });
  assert.equal(resolution.ok, true);
  assert.equal(
    buildProbeUrl(resolution.ok ? resolution.base : '', '/health/liveliness'),
    'http://gateway.internal:19001/health/liveliness',
  );
});

test('loopbackEndpoints derives every port from the frozen SERVICE_PORTS contract', async () => {
  const endpoints = loopbackEndpoints('10.0.0.7');
  assert.deepEqual({ ...endpoints }, {
    litellm: `http://10.0.0.7:${SERVICE_PORTS.litellm}`,
    n8n: `http://10.0.0.7:${SERVICE_PORTS.n8n}`,
    openclaw: `http://10.0.0.7:${SERVICE_PORTS.openclaw}`,
    'task-service': `http://10.0.0.7:${SERVICE_PORTS.task_service}`,
  });
  assert.equal(Object.isFrozen(endpoints), true);
});

test('resolveHealthEndpoints reads exactly the env names declared in .env.example', async () => {
  const env = {
    LITELLM_BASE_URL: 'http://litellm:1',
    N8N_BASE_URL: 'http://n8n:2',
    OPENCLAW_BASE_URL: 'http://openclaw:3',
    TASK_SERVICE_BASE_URL: 'http://task-service:4',
    UNRELATED_BASE_URL: 'http://nope:5',
  };
  assert.deepEqual({ ...resolveHealthEndpoints(env) }, {
    litellm: 'http://litellm:1',
    n8n: 'http://n8n:2',
    openclaw: 'http://openclaw:3',
    'task-service': 'http://task-service:4',
  });
  // An empty environment yields undefined everywhere — never a substituted default.
  assert.deepEqual({ ...resolveHealthEndpoints({}) }, {
    litellm: undefined,
    n8n: undefined,
    openclaw: undefined,
    'task-service': undefined,
  });

  // No env name was invented here: each one is declared in the committed template.
  const template = readFileSync(new URL('../../.env.example', import.meta.url), 'utf8');
  for (const name of HTTP_COMPONENTS) {
    assert.match(
      template,
      new RegExp(`^${ENDPOINT_ENV_VARS[name]}=`, 'm'),
      `${ENDPOINT_ENV_VARS[name]} is not declared in .env.example`,
    );
  }
});

test('the litellm probe never uses the billable bare /health path', async () => {
  // LiteLLM's `/health/liveliness` and `/health/readiness` are unauthenticated and free;
  // bare `/health` requires a key and fires a live call to every configured model.
  const litellm = HTTP_TARGETS.find((t) => t.name === 'litellm');
  assert.equal(litellm?.path, '/health/liveliness');
  assert.notEqual(litellm?.path, '/health');
  assert.deepEqual(
    HTTP_TARGETS.map((t) => t.name),
    [...HTTP_COMPONENTS],
  );
  for (const name of HTTP_COMPONENTS) assert.ok(COMPONENTS.includes(name));
});
