/**
 * The health aggregate over real HTTP, and the self-probe short circuit underneath it.
 *
 * Blocker B-18: `runHealthChecks` used to take one host for every component, so inside
 * compose the litellm/n8n/openclaw probes all resolved to 127.0.0.1 and reported critical
 * while those services were fine. It now takes one base URL per component, and this service
 * resolves them once in config.ts. The tests that matter here are the two failure shapes:
 * a component must never vanish from the report, and a missing endpoint must name the
 * environment variable that should have supplied it.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { COMPONENTS, ENDPOINT_ENV_VARS, HTTP_COMPONENTS } from '../reliability/index.ts';
import { SERVICE_PORTS } from '../contracts/sql.ts';
import { loadConfig } from './config.ts';
import { createSelfAwareFetch, effectivePort, isSelfProbe } from './probes.ts';
import { TEST_ENDPOINT_ENV, createTempDir, testEnv, withHarness } from './test-support.ts';

interface ReportBody {
  readonly overall: string;
  readonly components: readonly {
    readonly name: string;
    readonly status: string;
    readonly detail: string;
  }[];
  readonly unhealthy: readonly string[];
}

async function healthOf(get: (path: string) => Promise<Response>): Promise<ReportBody> {
  const response = await get('/health');
  assert.equal(response.status, 200, 'health must always answer, whatever it finds');
  return (await response.json()) as ReportBody;
}

function componentNamed(report: ReportBody, name: string): { status: string; detail: string } {
  const found = report.components.find((c) => c.name === name);
  assert.ok(found !== undefined, `component "${name}" vanished from the health report`);
  return found;
}

test('every component appears in the report when endpoints are configured and answering', async () => {
  await withHarness(async (h) => {
    const report = await healthOf(h.get);

    // The whole contract: nothing is ever silently absent.
    assert.deepEqual(
      [...report.components.map((c) => c.name)].sort(),
      [...COMPONENTS].sort(),
      'the report must list every declared component',
    );

    for (const name of HTTP_COMPONENTS) {
      const component = componentNamed(report, name);
      assert.equal(component.status, 'healthy', `${name}: ${component.detail}`);
    }
    assert.equal(componentNamed(report, 'postgres').status, 'healthy');
    assert.equal(report.overall, 'healthy');
    assert.deepEqual(report.unhealthy, []);
  });
});

test('a missing endpoint reports critical NAMING the variable, and never disappears', async () => {
  await withHarness(
    async (h) => {
      const report = await healthOf(h.get);

      const openclaw = componentNamed(report, 'openclaw');
      assert.equal(openclaw.status, 'critical');
      assert.match(
        openclaw.detail,
        new RegExp(ENDPOINT_ENV_VARS.openclaw),
        'the detail must name the environment variable that should have supplied the URL',
      );
      assert.match(openclaw.detail, /not configured/);
      assert.ok(report.unhealthy.includes('openclaw'));
      assert.equal(report.overall, 'critical');

      // The other components are unaffected: one missing variable is not a blackout.
      assert.equal(componentNamed(report, 'litellm').status, 'healthy');
      assert.equal(componentNamed(report, 'n8n').status, 'healthy');
      assert.equal(componentNamed(report, 'task-service').status, 'healthy');

      // And the aggregate is still served while degraded.
      assert.equal(report.components.length, COMPONENTS.length);
    },
    { env: { OPENCLAW_BASE_URL: '' } },
  );
});

test('a malformed endpoint is reported without echoing the configured value', async () => {
  const planted = ['not', 'a', 'url'].join('-');
  await withHarness(
    async (h) => {
      const report = await healthOf(h.get);
      const litellm = componentNamed(report, 'litellm');
      assert.equal(litellm.status, 'critical');
      assert.match(litellm.detail, new RegExp(ENDPOINT_ENV_VARS.litellm));
      assert.equal(
        litellm.detail.includes(planted),
        false,
        'a health detail is persisted and forwarded; it must not echo configured values',
      );
    },
    { env: { LITELLM_BASE_URL: planted } },
  );
});

test('config resolves the endpoints once, and reports only which are configured', async () => {
  const dir = createTempDir();
  const config = loadConfig(testEnv(dir));
  assert.equal(config.healthEndpoints.litellm, TEST_ENDPOINT_ENV.LITELLM_BASE_URL);
  assert.equal(config.healthEndpoints['task-service'], TEST_ENDPOINT_ENV.TASK_SERVICE_BASE_URL);

  // Absent endpoints stay undefined rather than being substituted.
  const partial = loadConfig(testEnv(dir, { N8N_BASE_URL: '' }));
  assert.equal(partial.healthEndpoints.n8n, '');
});

// ---------------------------------------------------------------------------
// The self-probe short circuit
// ---------------------------------------------------------------------------

test('effectivePort resolves a defaulted port from the scheme', async () => {
  assert.equal(effectivePort(new URL('http://task-service:8080/health')), 8080);
  assert.equal(effectivePort(new URL('http://task-service/health')), 80);
  assert.equal(effectivePort(new URL('https://task-service/health')), 443);
});

/**
 * The bug this covers: the self target used to be identified by `Number(parsed.port)`.
 * `URL.port` is EMPTY for a defaulted port, so `TASK_SERVICE_BASE_URL=http://task-service`
 * produced NaN, missed the self-check, and made /health fetch its own /health forever.
 * A health endpoint that hangs is worse than one that fails.
 */
test('a self probe is recognised even when the base URL omits its port', async () => {
  const options = {
    port: SERVICE_PORTS.task_service,
    fetch: async () => ({ ok: false, status: 599 }),
    selfBaseUrl: 'http://task-service',
  };
  assert.equal(isSelfProbe('http://task-service/health', options), true);
  assert.equal(isSelfProbe('http://task-service:80/health', options), true, 'origin normalises');
  assert.equal(isSelfProbe('http://litellm:4000/health/liveliness', options), false);
});

test('a self probe is recognised by port when no base URL is configured', async () => {
  const options = {
    port: SERVICE_PORTS.task_service,
    fetch: async () => ({ ok: false, status: 599 }),
    selfBaseUrl: undefined,
  };
  assert.equal(isSelfProbe(`http://127.0.0.1:${SERVICE_PORTS.task_service}/health`, options), true);
  assert.equal(isSelfProbe(`http://anything:${SERVICE_PORTS.litellm}/x`, options), false);
  assert.equal(isSelfProbe('not-a-url', options), false, 'an unparseable URL is not self');
});

test('the self-aware fetch answers itself locally and delegates everything else', async () => {
  const seen: string[] = [];
  const fetchLike = createSelfAwareFetch({
    port: SERVICE_PORTS.task_service,
    selfBaseUrl: 'http://task-service',
    fetch: async (url: string) => {
      seen.push(url);
      return { ok: true, status: 204 };
    },
  });

  const self = await fetchLike('http://task-service/health');
  assert.equal(self.ok, true);
  assert.equal(self.status, 200);
  assert.deepEqual(seen, [], 'the self target must never reach the network');

  const peer = await fetchLike('http://n8n:5678/healthz');
  assert.equal(peer.status, 204);
  assert.deepEqual(seen, ['http://n8n:5678/healthz']);
});

test('/health stays answerable and self-consistent while emergency-stopped', async () => {
  await withHarness(async (h) => {
    await h.post('/control/stop', { reason: 'drill' });
    const report = await healthOf(h.get);
    assert.equal(report.components.length, COMPONENTS.length);
    assert.equal(componentNamed(report, 'task-service').status, 'healthy');
  });
});
