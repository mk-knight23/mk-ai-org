/**
 * The cross-cutting HTTP contract: authentication on every non-probe route, body
 * limits, malformed input, unknown routes, secret hygiene, durability across a
 * restart, and graceful shutdown.
 *
 * The authentication test is driven from the ROUTE TABLE rather than a hand-written
 * list, so a route added tomorrow is covered by this test the moment it is
 * registered. That is the whole point: a new route cannot silently skip the check.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { PUBLIC_PATHS, ROUTES, requiresSecret } from './routes.ts';
import { MAX_BODY_BYTES } from './server.ts';
import {
  TEST_SECRET,
  WRONG_SECRET,
  countRows,
  intakeEnvelope,
  restartHarness,
  startHarness,
  stopHarness,
  testEnv,
  withHarness,
} from './test-support.ts';

/** Concrete path for a pattern; the value of an :id never reaches the auth check. */
function concretePath(pattern: string): string {
  return pattern
    .split('/')
    .map((segment) => (segment.startsWith(':') ? 'auth-probe-id' : segment))
    .join('/');
}

test('every route that requires the shared secret rejects a missing or wrong one', async () => {
  await withHarness(async (h) => {
    const guarded = ROUTES.filter(requiresSecret);
    assert.ok(guarded.length > 0);
    assert.equal(guarded.length, ROUTES.length - PUBLIC_PATHS.length);

    for (const route of guarded) {
      const path = concretePath(route.path);
      const label = `${route.method} ${route.path}`;

      const missing = route.method === 'GET'
        ? await h.get(path, null)
        : await h.post(path, {}, null);
      assert.equal(missing.status, 401, `${label} must reject a missing secret`);
      assert.equal(((await missing.json()) as Record<string, unknown>).reason, 'unauthenticated');

      const wrong = route.method === 'GET'
        ? await h.get(path, WRONG_SECRET)
        : await h.post(path, {}, WRONG_SECRET);
      assert.equal(wrong.status, 401, `${label} must reject a wrong secret`);
    }

    // Nothing was created by any of those attempts.
    assert.equal(await countRows(h, 'tasks'), 0);
    assert.equal(await countRows(h, 'approvals'), 0);
  });
});

test('the probe paths answer without a secret, because infrastructure calls them that way', async () => {
  await withHarness(async (h) => {
    for (const path of PUBLIC_PATHS) {
      const response = await h.get(path, null);
      assert.equal(response.status, 200, `${path} must answer unauthenticated`);
    }
    const probe = await h.get('/internal/health/postgres', null);
    const body = (await probe.json()) as Record<string, unknown>;
    assert.equal(body.ok, true);
    assert.equal(body.backend, 'sqlite');
    assert.match(String(body.note), /B-10/);
  });
});

test('an oversized body is a clean 413', async () => {
  await withHarness(async (h) => {
    const oversized = JSON.stringify({ padding: 'x'.repeat(MAX_BODY_BYTES + 1_024) });
    const response = await h.raw('POST', '/tasks', oversized);
    assert.equal(response.status, 413);
    assert.match(String(((await response.json()) as Record<string, unknown>).reason), /limit/);
    assert.equal(await countRows(h, 'tasks'), 0);

    // The process is still healthy afterwards.
    const live = await h.get('/healthz');
    assert.equal(live.status, 200);
  });
});

test('malformed JSON is a 400 and never takes the process down', async () => {
  await withHarness(async (h) => {
    const response = await h.raw('POST', '/tasks', '{"type": "task.received", ');
    assert.equal(response.status, 400);
    assert.match(String(((await response.json()) as Record<string, unknown>).reason), /malformed JSON/);

    const empty = await h.raw('POST', '/tasks', '');
    assert.equal(empty.status, 400, 'an empty body fails validation, not the process');

    const accepted = await h.post('/tasks', intakeEnvelope({ updateId: 51 }));
    assert.equal(accepted.status, 201, 'the server still serves valid requests');
  });
});

test('an unknown route is a 404 with no detail', async () => {
  await withHarness(async (h) => {
    const response = await h.get('/definitely-not-a-route');
    assert.equal(response.status, 404);
    assert.deepEqual(await response.json(), {});

    // A known path with the wrong method is equally uninformative.
    const wrongMethod = await h.post('/healthz', {});
    assert.equal(wrongMethod.status, 404);
    assert.deepEqual(await wrongMethod.json(), {});
  });
});

test('no response body contains the shared secret or any environment value', async () => {
  await withHarness(async (h) => {
    const databaseUrl = String(testEnv(h.dir).DATABASE_URL);
    const created = await h.post('/tasks', intakeEnvelope({ updateId: 52, intent: 'email' }));
    const createdBody = await created.text();
    const taskId = String((JSON.parse(createdBody) as Record<string, unknown>).task_id);

    const bodies = [createdBody];
    for (const path of ['/status', '/cost', '/health', '/healthz', `/tasks/${taskId}`, '/tasks?state=awaiting_approval']) {
      const response = await h.get(path);
      assert.equal(response.status, 200, path);
      bodies.push(await response.text());
    }

    for (const body of bodies) {
      assert.equal(body.includes(TEST_SECRET), false, 'a response leaked the shared secret');
      assert.equal(body.includes(databaseUrl), false, 'a response leaked DATABASE_URL');
      assert.equal(body.includes(h.dir), false, 'a response leaked a filesystem path');
      assert.equal(body.includes('token_hash'), false, 'a response leaked a token hash');
    }
  });
});

test('reads answer: a task by id, a list by state, and an unknown state is refused', async () => {
  await withHarness(async (h) => {
    const created = await h.post('/tasks', intakeEnvelope({ updateId: 53 }));
    const taskId = String(((await created.json()) as Record<string, unknown>).task_id);

    const byId = await h.get(`/tasks/${taskId}`);
    assert.equal(byId.status, 200);
    const task = ((await byId.json()) as Record<string, Record<string, unknown>>).task;
    assert.equal(task.id, taskId);

    const queued = await h.get('/tasks?state=queued');
    assert.equal(queued.status, 200);
    const list = (await queued.json()) as Record<string, unknown>;
    assert.equal(list.count, 1);

    const missingState = await h.get('/tasks');
    assert.equal(missingState.status, 400);

    const badState = await h.get('/tasks?state=nirvana');
    assert.equal(badState.status, 400);

    const unknownTask = await h.get('/tasks/00000000-0000-4000-8000-000000000000');
    assert.equal(unknownTask.status, 404);
  });
});

test('the internal routes n8n calls answer honestly about what they did', async () => {
  await withHarness(async (h) => {
    const created = await h.post(
      '/tasks',
      intakeEnvelope({ updateId: 54, intent: 'code', risk: 'critical' }),
    );
    const taskId = String(((await created.json()) as Record<string, unknown>).task_id);

    // The exact body automation/n8n/workflows/08-emergency-stop.json sends.
    const cancel = await h.post('/internal/tasks/cancel', {
      task_id: taskId,
      from_state: 'queued',
      to_state: 'cancelled',
      drain: true,
      grace_seconds: 20,
      rollback_partial_writes: true,
    });
    assert.equal(cancel.status, 200);
    const cancelBody = (await cancel.json()) as Record<string, unknown>;
    assert.equal(cancelBody.to, 'cancelled');
    assert.equal(cancelBody.drained, false);
    assert.equal(cancelBody.rollback_performed, false);

    // A second cancel is refused: cancelled is terminal.
    const again = await h.post('/internal/tasks/cancel', { task_id: taskId });
    assert.equal(again.status, 409);

    // The restart endpoint refuses rather than claiming a restart it cannot do.
    const restart = await h.post('/internal/components/restart', {
      component: 'litellm',
      window_start: '2026-08-04T12:00:00.000Z',
      attempt_no: 1,
      graceful: true,
      timeout_seconds: 30,
    });
    assert.equal(restart.status, 501);
    const restartBody = (await restart.json()) as Record<string, unknown>;
    assert.equal(restartBody.restarted, false);
    assert.match(String(restartBody.reason), /no container-control capability/);

    // intake/disable and intake/enable are the emergency stop under n8n's names.
    const disable = await h.post('/internal/intake/disable', {
      blocked: true,
      keep_status_endpoint: true,
      reason: 'emergency stop',
    });
    assert.equal(disable.status, 200);
    assert.equal(((await disable.json()) as Record<string, unknown>).stopped, true);
    assert.equal((await h.get('/status')).status, 200);

    const enable = await h.post('/internal/intake/enable', { reason: 'all clear' });
    assert.equal(enable.status, 200);
    assert.equal(((await enable.json()) as Record<string, unknown>).stopped, false);
  });
});

test('state survives a process-level restart: the database is closed and reopened', async () => {
  const first = await startHarness();
  let second: Awaited<ReturnType<typeof startHarness>> | null = null;
  try {
    const created = await first.post('/tasks', intakeEnvelope({ updateId: 55 }));
    const taskId = String(((await created.json()) as Record<string, unknown>).task_id);
    await first.post(`/tasks/${taskId}/claim`, {});
    await first.post('/control/stop', { reason: 'before restart' });

    second = await restartHarness(first);

    // The old listener is gone and its database handle is closed.
    await assert.rejects(() => fetch(`${first.base}/healthz`));

    const reread = await second.get(`/tasks/${taskId}`);
    assert.equal(reread.status, 200);
    const task = ((await reread.json()) as Record<string, Record<string, unknown>>).task;
    assert.equal(task.id, taskId);
    assert.equal(task.state, 'running', 'the last persisted state survived the restart');

    // The emergency stop is durable state, not process memory.
    const status = await second.get('/status');
    const statusBody = (await status.json()) as Record<string, Record<string, unknown>>;
    assert.equal(statusBody.emergency_stop.stopped, true);
    const refused = await second.post('/tasks', intakeEnvelope({ updateId: 56 }));
    assert.equal(refused.status, 503);
  } finally {
    if (second === null) await stopHarness(first);
    else await stopHarness(second);
  }
});

test('MK_EMERGENCY_STOP=true at boot engages the durable stop', async () => {
  await withHarness(
    async (h) => {
      const status = await h.get('/status');
      const body = (await status.json()) as Record<string, Record<string, unknown>>;
      assert.equal(body.emergency_stop.stopped, true);
      assert.equal(body.emergency_stop.actor, 'boot');
      const refused = await h.post('/tasks', intakeEnvelope({ updateId: 57 }));
      assert.equal(refused.status, 503);
    },
    { env: { MK_EMERGENCY_STOP: 'true' } },
  );
});

test('shutdown is graceful: the listener stops and the database is closed', async () => {
  const h = await startHarness();
  try {
    const created = await h.post('/tasks', intakeEnvelope({ updateId: 58 }));
    assert.equal(created.status, 201);

    await h.handle.shutdown();
    await assert.rejects(() => fetch(`${h.base}/healthz`), 'the listener must be closed');

    // Idempotent: a second shutdown neither throws nor double-closes.
    await h.handle.shutdown();
    await assert.rejects(h.services.client.get('SELECT 1 AS ok'));
  } finally {
    await stopHarness(h);
  }
});
