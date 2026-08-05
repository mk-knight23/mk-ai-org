/**
 * Contract 1 over real HTTP: validation order, idempotency, the emergency stop and
 * both budget guards. Every request goes through a real listener and a real
 * on-disk SQLite database.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { BUDGET } from '../contracts/budget.ts';
import { APPROVAL_TOKEN_CHARS, isWellFormedApprovalToken } from '../core/approval-service.ts';
import { countRows, intakeEnvelope, withHarness } from './test-support.ts';

test('intake accepts a valid envelope, returns a task id, and persists exactly one task', async () => {
  await withHarness(async (h) => {
    const response = await h.post('/tasks', intakeEnvelope({ updateId: 7 }));
    assert.equal(response.status, 201);
    const body = (await response.json()) as Record<string, unknown>;

    assert.equal(typeof body.task_id, 'string');
    assert.equal(body.state, 'queued');
    assert.equal(body.requires_approval, false);
    assert.equal(body.duplicate, false);
    assert.equal(await countRows(h, 'tasks'), 1);

    const stored = await h.services.tasks.getTask(String(body.task_id));
    assert.ok(stored !== undefined);
    assert.equal(stored.state, 'queued');
    assert.equal(stored.idempotency_key, 'telegram:update:7');
    assert.equal(stored.intent, 'research');
  });
});

test('the same idempotency_key posted twice yields one task row and the same id', async () => {
  await withHarness(async (h) => {
    const first = await h.post('/tasks', intakeEnvelope({ updateId: 42 }));
    const second = await h.post('/tasks', intakeEnvelope({ updateId: 42 }));

    assert.equal(first.status, 201);
    assert.equal(second.status, 200);
    const a = (await first.json()) as Record<string, unknown>;
    const b = (await second.json()) as Record<string, unknown>;

    assert.equal(a.task_id, b.task_id);
    assert.equal(b.duplicate, true);
    assert.equal(await countRows(h, 'tasks'), 1);
    // The replay must not double the audit trail either.
    assert.equal(
      await countRows(h, 'task_events'),
      await countRows(h, 'audit_log'),
      'every event still has exactly one audit row',
    );
  });
});

test('an email intent parks the task behind an approval and returns the one-time token once', async () => {
  await withHarness(async (h) => {
    const response = await h.post(
      '/tasks',
      intakeEnvelope({ updateId: 8, intent: 'email', goal: 'reply to the tuition enquiry' }),
    );
    assert.equal(response.status, 201);
    const body = (await response.json()) as Record<string, unknown>;

    assert.equal(body.state, 'awaiting_approval');
    assert.equal(body.requires_approval, true);
    assert.equal(typeof body.approval_id, 'string');
    assert.equal(typeof body.approval_token, 'string');
    assert.equal(await countRows(h, 'approvals'), 1);

    // The token has core's real shape (D-0008 base64url), checked against core's own
    // derived constant so this assertion cannot drift from the minter.
    const token = String(body.approval_token);
    assert.equal(isWellFormedApprovalToken(token), true);
    assert.equal(token.length, APPROVAL_TOKEN_CHARS);

    // The raw token is never stored; only its sha256, which stays 64 hex characters.
    const row = await h.services.client.get<{ token_hash: string }>(
      'SELECT token_hash FROM approvals WHERE id = ?',
      [String(body.approval_id)],
    );
    assert.ok(row !== undefined);
    assert.notEqual(row.token_hash, token);
    assert.equal(row.token_hash.length, 64, 'sha256 hex, unaffected by the token encoding');
  });
});

test('intake is refused while emergency-stopped, and /health and /status still answer', async () => {
  await withHarness(async (h) => {
    const stop = await h.post('/control/stop', { actor: 'operator', reason: 'drill' });
    assert.equal(stop.status, 200);

    const refused = await h.post('/tasks', intakeEnvelope({ updateId: 9 }));
    assert.equal(refused.status, 503);
    const refusedBody = (await refused.json()) as Record<string, unknown>;
    assert.match(String(refusedBody.reason), /emergency stop engaged/);
    assert.equal(await countRows(h, 'tasks'), 0);

    const health = await h.get('/health');
    assert.equal(health.status, 200, 'health must stay answerable while stopped');
    const report = (await health.json()) as Record<string, unknown>;
    assert.ok(Array.isArray(report.components));
    assert.ok((report.components as unknown[]).length > 0);

    const status = await h.get('/status');
    assert.equal(status.status, 200);
    const statusBody = (await status.json()) as Record<string, Record<string, unknown>>;
    assert.equal(statusBody.emergency_stop.stopped, true);

    // Liveness must also survive the stop: it is the container's own probe.
    const live = await h.get('/healthz');
    assert.equal(live.status, 200);
    assert.equal(((await live.json()) as Record<string, unknown>).stopped, true);
  });
});

test('a controlled resume reopens intake', async () => {
  await withHarness(async (h) => {
    await h.post('/control/stop', { reason: 'drill' });
    await h.post('/control/resume', { reason: 'drill over' });

    const accepted = await h.post('/tasks', intakeEnvelope({ updateId: 11 }));
    assert.equal(accepted.status, 201);
    assert.equal(await countRows(h, 'tasks'), 1);
  });
});

test('intake is blocked when the month has already reached the hard stop', async () => {
  await withHarness(async (h) => {
    await h.services.client.run(
      `INSERT INTO cost_ledger (id, task_id, alias, real_model, provider, tokens_in, tokens_out, usd, occurred_at)
       VALUES (?, NULL, 'mk-fast', 'glm-4.7-flashx', 'zai', 0, 0, ?, ?)`,
      ['ledger-over-budget', BUDGET.MONTHLY_HARD_STOP_USD + 1, new Date().toISOString()],
    );

    const response = await h.post('/tasks', intakeEnvelope({ updateId: 12 }));
    assert.equal(response.status, 402);
    const body = (await response.json()) as Record<string, unknown>;
    assert.match(String(body.reason), /hard stop/i);
    assert.equal(await countRows(h, 'tasks'), 0);
  });
});

test('intake is blocked when the chosen model is unpriceable', async () => {
  await withHarness(async (h) => {
    // mk-vision routes to a model whose price is not doc-verified.
    const response = await h.post('/tasks', intakeEnvelope({ updateId: 13, modelAlias: 'mk-vision' }));
    assert.equal(response.status, 402);
    const body = (await response.json()) as Record<string, unknown>;
    assert.match(String(body.reason), /pricing unverified/);
    assert.equal(await countRows(h, 'tasks'), 0, 'an unpriceable task must not be created at all');
  });
});

test('a malformed envelope is refused before anything is written', async () => {
  await withHarness(async (h) => {
    const wrongType = await h.post('/tasks', { ...intakeEnvelope(), type: 'task.result' });
    assert.equal(wrongType.status, 400);
    assert.match(String(((await wrongType.json()) as Record<string, unknown>).reason), /task\.received/);

    const noGoal = await h.post('/tasks', {
      ...intakeEnvelope(),
      payload: { intent: 'research' },
    });
    assert.equal(noGoal.status, 400);

    const badIntent = await h.post('/tasks', {
      ...intakeEnvelope(),
      payload: { goal: 'do a thing', intent: 'sorcery' },
    });
    assert.equal(badIntent.status, 400);

    assert.equal(await countRows(h, 'tasks'), 0);
  });
});

test('a caller-supplied risk cannot go below the intent risk floor', async () => {
  await withHarness(async (h) => {
    const response = await h.post(
      '/tasks',
      intakeEnvelope({ updateId: 14, intent: 'code', risk: 'low' }),
    );
    assert.equal(response.status, 201);
    const body = (await response.json()) as Record<string, unknown>;
    const stored = await h.services.tasks.getTask(String(body.task_id));
    assert.ok(stored !== undefined);
    assert.notEqual(stored.risk, 'low');
  });
});
