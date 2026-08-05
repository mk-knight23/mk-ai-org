/**
 * Contract 2 over real HTTP: the worker reports, the SERVICE transitions and the
 * SERVICE writes the ledger. A worker's claim is an input, never an authority.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { countRows, intakeEnvelope, withHarness } from './test-support.ts';
import type { Harness } from './test-support.ts';

/** Intake -> queued -> running, all through the HTTP surface. */
async function runningTask(h: Harness, updateId: number): Promise<string> {
  const created = await h.post('/tasks', intakeEnvelope({ updateId }));
  assert.equal(created.status, 201);
  const taskId = String(((await created.json()) as Record<string, unknown>).task_id);
  const claimed = await h.post(`/tasks/${taskId}/claim`, {});
  assert.equal(claimed.status, 200);
  assert.equal(((await claimed.json()) as Record<string, unknown>).to, 'running');
  return taskId;
}

test('a worker report drives the transition the service decides on', async () => {
  await withHarness(async (h) => {
    const taskId = await runningTask(h, 21);
    const response = await h.post(`/tasks/${taskId}/report`, {
      task_id: taskId,
      outcome: 'failure',
      result: 'the source site refused the request',
      tokens_in: 0,
      tokens_out: 0,
    });
    assert.equal(response.status, 200);
    const body = (await response.json()) as Record<string, unknown>;
    assert.equal(body.from, 'running');
    assert.equal(body.to, 'failed');
    assert.equal(body.transitioned, true);

    const stored = await h.services.tasks.getTask(taskId);
    assert.ok(stored !== undefined);
    assert.equal(stored.state, 'failed');
  });
});

test('a worker reporting success does NOT by itself mark the task completed', async () => {
  await withHarness(async (h) => {
    const taskId = await runningTask(h, 22);
    const response = await h.post(`/tasks/${taskId}/report`, {
      task_id: taskId,
      outcome: 'success',
      result: 'tuition figures collected',
      tokens_in: 1_200,
      tokens_out: 400,
      real_model: 'qwen-long-latest',
      usd: 99,
    });
    assert.equal(response.status, 200);
    const body = (await response.json()) as Record<string, unknown>;

    assert.equal(body.to, 'validating');
    assert.notEqual(body.to, 'completed');

    const stored = await h.services.tasks.getTask(taskId);
    assert.ok(stored !== undefined);
    assert.equal(stored.state, 'validating');
    assert.notEqual(stored.state, 'completed');
  });
});

test('an illegal transition is refused with an error naming both states, and nothing changes', async () => {
  await withHarness(async (h) => {
    const created = await h.post('/tasks', intakeEnvelope({ updateId: 23 }));
    const taskId = String(((await created.json()) as Record<string, unknown>).task_id);
    // The task is `queued`; queued -> validating is not in LEGAL_TRANSITIONS.
    const response = await h.post(`/tasks/${taskId}/report`, {
      outcome: 'success',
      tokens_in: 0,
      tokens_out: 0,
    });
    assert.equal(response.status, 409);
    const body = (await response.json()) as Record<string, unknown>;
    assert.match(String(body.reason), /illegal task transition "queued" -> "validating"/);
    assert.match(String(body.reason), /LEGAL_TRANSITIONS/);

    const stored = await h.services.tasks.getTask(taskId);
    assert.ok(stored !== undefined);
    assert.equal(stored.state, 'queued');
    // Refused, not dropped.
    assert.equal((await h.services.deadLetters.listUnresolved()).length, 1);
  });
});

test('the cost row and the transition are atomic: ledger sum equals tasks.spent_usd', async () => {
  await withHarness(async (h) => {
    const taskId = await runningTask(h, 24);
    const response = await h.post(`/tasks/${taskId}/report`, {
      outcome: 'success',
      tokens_in: 10_000,
      tokens_out: 5_000,
      real_model: 'qwen-long-latest',
      usd: 12.5,
    });
    assert.equal(response.status, 200);
    const body = (await response.json()) as Record<string, Record<string, unknown>>;

    assert.ok(body.cost !== null);
    assert.equal(typeof body.cost.usd, 'number');
    assert.ok(Number(body.cost.usd) > 0);
    // The worker's claimed figure is recorded for comparison, never used.
    assert.equal(body.cost.claimed_usd, 12.5);
    assert.notEqual(body.cost.usd, 12.5);

    const ledger = await h.services.client.get<{ total: number }>(
      'SELECT SUM(usd) AS total FROM cost_ledger WHERE task_id = ?',
      [taskId],
    );
    const stored = await h.services.tasks.getTask(taskId);
    assert.ok(ledger !== undefined && stored !== undefined);
    assert.equal(Number(ledger.total), stored.spent_usd);
    assert.equal(Number(ledger.total), Number(body.cost.usd));
    assert.equal(await countRows(h, 'cost_ledger'), 1);

    const cost = await h.get('/cost');
    const costBody = (await cost.json()) as Record<string, unknown>;
    assert.equal(costBody.ledger_matches_tasks, true);
    assert.equal(costBody.ledger_rows, 1);
  });
});

test('an unpriceable model refuses the whole report: no cost row, no transition, dead-lettered', async () => {
  await withHarness(async (h) => {
    const taskId = await runningTask(h, 25);
    const response = await h.post(`/tasks/${taskId}/report`, {
      outcome: 'success',
      tokens_in: 500,
      tokens_out: 500,
      // A registry model whose pricing is not doc-verified.
      real_model: 'qwen3-vl-plus',
    });
    assert.equal(response.status, 409);
    const body = (await response.json()) as Record<string, unknown>;
    assert.match(String(body.reason), /pricing unverified/);
    assert.equal(typeof body.dead_letter_id, 'string');

    assert.equal(await countRows(h, 'cost_ledger'), 0);
    const stored = await h.services.tasks.getTask(taskId);
    assert.ok(stored !== undefined);
    assert.equal(stored.state, 'running');
    assert.equal(stored.spent_usd, 0);
  });
});

test('a model that is not in the registry is refused rather than assigned a provider', async () => {
  await withHarness(async (h) => {
    const taskId = await runningTask(h, 26);
    const response = await h.post(`/tasks/${taskId}/report`, {
      outcome: 'success',
      tokens_in: 100,
      tokens_out: 100,
      real_model: 'some-model-nobody-registered',
    });
    assert.equal(response.status, 409);
    assert.match(
      String(((await response.json()) as Record<string, unknown>).reason),
      /not in the provider registry/,
    );
    assert.equal(await countRows(h, 'cost_ledger'), 0);
  });
});

test('needs_approval creates a gate without transitioning the task', async () => {
  await withHarness(async (h) => {
    const taskId = await runningTask(h, 27);
    const response = await h.post(`/tasks/${taskId}/report`, {
      outcome: 'needs_approval',
      tokens_in: 0,
      tokens_out: 0,
      result: 'about to publish to the live site',
    });
    assert.equal(response.status, 200);
    const body = (await response.json()) as Record<string, unknown>;
    assert.equal(body.transitioned, false);
    assert.equal(body.to, 'running');
    assert.equal(typeof body.approval_id, 'string');
    assert.equal(typeof body.approval_token, 'string');
    assert.equal(await countRows(h, 'approvals'), 1);
  });
});

test('a report for an unknown task is a 404 and writes nothing', async () => {
  await withHarness(async (h) => {
    const response = await h.post('/tasks/does-not-exist/report', {
      outcome: 'success',
      tokens_in: 0,
      tokens_out: 0,
    });
    assert.equal(response.status, 404);
    assert.equal(await countRows(h, 'cost_ledger'), 0);
  });
});

test('an unknown outcome is a 400', async () => {
  await withHarness(async (h) => {
    const taskId = await runningTask(h, 28);
    const response = await h.post(`/tasks/${taskId}/report`, { outcome: 'probably_fine' });
    assert.equal(response.status, 400);
  });
});
