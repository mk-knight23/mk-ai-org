/**
 * The Telegram seam, exercised against the real server: the dispatcher's
 * `TaskService`, its `ApprovalLookup`, and the `currentPayloadHash` resolver whose
 * failure mode must be a refusal.
 *
 * Types are erased at runtime in this repository (native TypeScript, no compiler
 * step), so these tests assert the SHAPE and the BEHAVIOUR rather than trusting a
 * type annotation nobody checks.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { verifyCallback } from '../telegram/approval-card.ts';
import { buildCallbackData } from '../telegram/approval-card.ts';
import { UNRESOLVABLE_PAYLOAD_HASH } from './routes.ts';
import {
  createApprovalLookup,
  createPayloadHashResolver,
  createTelegramTaskService,
} from './telegram-adapter.ts';
import { TEST_DECIDER, TEST_OPERATOR, TEST_SECRET, withHarness } from './test-support.ts';
import type { Harness } from './test-support.ts';

function clientFor(h: Harness): { baseUrl: string; secret: string } {
  return { baseUrl: h.base, secret: TEST_SECRET };
}

function decisionFor(intent: string, alias: string | null): Record<string, unknown> {
  return {
    intent,
    project: null,
    risk: 'low',
    worker: 'hermes',
    model_alias: alias,
    estimated_budget_usd: 0.05,
    requires_approval: false,
    approval_actions: [],
    refusal: null,
    flags: [],
    override_claims_ignored: [],
  };
}

test('the adapter exposes exactly the three methods the dispatcher calls', async () => {
  await withHarness(async (h) => {
    const tasks = createTelegramTaskService(clientFor(h));
    for (const name of ['submit', 'report', 'control']) {
      assert.equal(typeof (tasks as unknown as Record<string, unknown>)[name], 'function', name);
    }
  });
});

test('submit creates a task through HTTP and is idempotent per Telegram update', async () => {
  await withHarness(async (h) => {
    const tasks = createTelegramTaskService(clientFor(h));
    const submission = {
      operator: TEST_OPERATOR,
      goal: 'research barber tuition',
      decision: decisionFor('research', 'mk-research'),
      idempotency_key: 'telegram:update:900',
      source: 'telegram',
    };

    const first = await tasks.submit(submission as never);
    const second = await tasks.submit(submission as never);

    assert.equal(typeof first.task_id, 'string');
    assert.equal(first.task_id, second.task_id);
    assert.match(first.message, /queued/);

    const rows = h.services.client.get<{ n: number }>('SELECT COUNT(*) AS n FROM tasks');
    assert.equal(Number(rows?.n), 1);
  });
});

test('submit surfaces a refusal instead of inventing a task id', async () => {
  await withHarness(async (h) => {
    const tasks = createTelegramTaskService(clientFor(h));
    await h.post('/control/stop', { reason: 'drill' });
    await assert.rejects(
      () =>
        tasks.submit({
          operator: TEST_OPERATOR,
          goal: 'anything',
          decision: decisionFor('research', 'mk-research'),
          idempotency_key: 'telegram:update:901',
          source: 'telegram',
        } as never),
      /intake refused/,
    );
  });
});

test('report answers the reads it can and refuses to fake the ones it cannot', async () => {
  await withHarness(async (h) => {
    const tasks = createTelegramTaskService(clientFor(h));
    const status = await tasks.report({ kind: 'status', operator: TEST_OPERATOR });
    assert.match(status, /task-service/);

    const cost = await tasks.report({ kind: 'cost', operator: TEST_OPERATOR });
    assert.match(cost, /ledger_rows/);

    const agents = await tasks.report({ kind: 'agents', operator: TEST_OPERATOR });
    assert.match(agents, /no worker process has ever been dispatched/i);
  });
});

test('control stops and resumes the system, and refuses a token-less approval', async () => {
  await withHarness(async (h) => {
    const tasks = createTelegramTaskService(clientFor(h));

    const stopped = await tasks.control({ kind: 'emergency-stop', operator: TEST_OPERATOR });
    assert.match(stopped, /Emergency stop engaged/);
    assert.equal(((await (await h.get('/healthz')).json()) as Record<string, unknown>).stopped, true);

    const resumed = await tasks.control({ kind: 'resume', operator: TEST_OPERATOR });
    assert.match(resumed, /resumed/);

    const approve = await tasks.control({
      kind: 'approve',
      operator: TEST_DECIDER,
      taskId: 'whatever',
    });
    assert.match(approve, /one-time token/);
    assert.match(approve, /no token-less decision path/);
  });
});

test('the payload-hash resolver returns a real sha256, and a refusal sentinel otherwise', async () => {
  await withHarness(async (h) => {
    const resolve = createPayloadHashResolver(clientFor(h));
    const created = await h.post('/tasks', {
      id: 'event-902',
      type: 'task.received',
      idempotency_key: 'telegram:update:902',
      task_id: null,
      actor: TEST_OPERATOR,
      occurred_at: new Date().toISOString(),
      payload: { goal: 'send the tuition reply', intent: 'email', source: 'telegram' },
    });
    const body = (await created.json()) as Record<string, unknown>;

    const hash = await resolve(String(body.task_id));
    assert.match(hash, /^[0-9a-f]{64}$/);

    const unknown = await resolve('00000000-0000-4000-8000-000000000000');
    assert.equal(unknown, UNRESOLVABLE_PAYLOAD_HASH);
    assert.equal(/^[0-9a-f]{64}$/.test(unknown), false, 'the sentinel must never pass as a hash');

    // An unreachable service is also a refusal, never an approval.
    const offline = createPayloadHashResolver({ baseUrl: 'http://127.0.0.1:1', secret: TEST_SECRET });
    assert.equal(await offline('any'), UNRESOLVABLE_PAYLOAD_HASH);
  });
});

test('the in-process ApprovalLookup finds a core-issued approval by its token hash', async () => {
  await withHarness(async (h) => {
    const created = await h.post('/tasks', {
      id: 'event-903',
      type: 'task.received',
      idempotency_key: 'telegram:update:903',
      task_id: null,
      actor: TEST_OPERATOR,
      occurred_at: new Date().toISOString(),
      payload: { goal: 'send the tuition reply', intent: 'email', source: 'telegram' },
    });
    const body = (await created.json()) as Record<string, unknown>;
    const token = String(body.approval_token);

    const lookup = createApprovalLookup(h.services.client);
    const tokenHash = createHash('sha256').update(token, 'utf8').digest('hex');
    const found = lookup.findByTokenHash(tokenHash);
    assert.ok(found !== undefined);
    assert.equal(found.id, String(body.approval_id));
    assert.equal(found.state, 'pending');
    assert.equal(found.requested_by, TEST_OPERATOR);

    // The binding this service serves is the one the verifier compares against.
    const resolve = createPayloadHashResolver(clientFor(h));
    assert.equal(await resolve(found.task_id), found.payload_hash);

    // Tampering with what would run breaks the binding, which is the whole point.
    h.services.client.run('UPDATE tasks SET goal = ? WHERE id = ?', ['different', found.task_id]);
    assert.notEqual(await resolve(found.task_id), found.payload_hash);
  });
});

/**
 * A real cross-package incompatibility, asserted rather than described: core's
 * ApprovalService mints a 64-character HEX token, while the Telegram inline
 * keyboard requires a 43-character base64url token to fit Telegram's 64-byte
 * callback_data limit. A core-issued token therefore cannot travel in a callback
 * button at all. Both sides are owned elsewhere, so this test pins the defect
 * instead of papering over it — see coordination/status/task-service.md.
 */
test('a core-issued hex token cannot fit Telegram callback data (recorded incompatibility)', async () => {
  await withHarness(async (h) => {
    const created = await h.post('/tasks', {
      id: 'event-904',
      type: 'task.received',
      idempotency_key: 'telegram:update:904',
      task_id: null,
      actor: TEST_OPERATOR,
      occurred_at: new Date().toISOString(),
      payload: { goal: 'send the tuition reply', intent: 'email', source: 'telegram' },
    });
    const token = String(((await created.json()) as Record<string, unknown>).approval_token);
    assert.equal(token.length, 64);
    assert.match(token, /^[0-9a-f]{64}$/);

    assert.throws(() => buildCallbackData('approve', token), /64-byte limit/);

    // And the verifier refuses the oversized data rather than half-accepting it.
    const verdict = verifyCallback({
      callbackData: ['1', 'a', token].join('|'),
      actorUserId: TEST_DECIDER,
      allowlist: [TEST_OPERATOR, TEST_DECIDER],
      store: createApprovalLookup(h.services.client),
      now: new Date(),
    });
    assert.equal(verdict.ok, false);
  });
});

test('a malformed token hash is not looked up at all', async () => {
  await withHarness(async (h) => {
    const lookup = createApprovalLookup(h.services.client);
    assert.equal(lookup.findByTokenHash('not-a-hash'), undefined);
    assert.equal(lookup.findByTokenHash(''), undefined);
  });
});
