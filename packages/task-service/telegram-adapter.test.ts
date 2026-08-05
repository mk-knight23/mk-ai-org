/**
 * The adapter surface Team E's dispatcher calls: `TaskService.submit`, `.report` and
 * `.control`, exercised against the real server over HTTP.
 *
 * Types are erased at runtime in this repository, so these tests assert BEHAVIOUR as well
 * as shape. The token/callback seam lives in telegram-seam.test.ts.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  TEST_DECIDER,
  TEST_OPERATOR,
  adapterClient,
  intakeEnvelope,
  withHarness,
} from './test-support.ts';
import { createTelegramTaskService } from './telegram-adapter.ts';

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
    const tasks = createTelegramTaskService(adapterClient(h));
    for (const name of ['submit', 'report', 'control']) {
      assert.equal(typeof (tasks as unknown as Record<string, unknown>)[name], 'function', name);
    }
  });
});

test('submit creates a task through HTTP and is idempotent per Telegram update', async () => {
  await withHarness(async (h) => {
    const tasks = createTelegramTaskService(adapterClient(h));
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

    const rows = await h.services.client.get<{ n: number }>('SELECT COUNT(*) AS n FROM tasks');
    assert.equal(Number(rows?.n), 1);
  });
});

test('submit surfaces a refusal instead of inventing a task id', async () => {
  await withHarness(async (h) => {
    const tasks = createTelegramTaskService(adapterClient(h));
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
    const tasks = createTelegramTaskService(adapterClient(h));
    const status = await tasks.report({ kind: 'status', operator: TEST_OPERATOR });
    assert.match(status, /task-service/);

    const cost = await tasks.report({ kind: 'cost', operator: TEST_OPERATOR });
    assert.match(cost, /ledger_rows/);

    const agents = await tasks.report({ kind: 'agents', operator: TEST_OPERATOR });
    assert.match(agents, /no worker process has ever been dispatched/i);
  });
});

test('control stops and resumes the system', async () => {
  await withHarness(async (h) => {
    const tasks = createTelegramTaskService(adapterClient(h));

    const stopped = await tasks.control({ kind: 'emergency-stop', operator: TEST_OPERATOR });
    assert.match(stopped, /Emergency stop engaged/);
    assert.equal(((await (await h.get('/healthz')).json()) as Record<string, unknown>).stopped, true);

    const resumed = await tasks.control({ kind: 'resume', operator: TEST_OPERATOR });
    assert.match(resumed, /resumed/);
  });
});

/**
 * B-17 closed: Team E made `approval: {approvalId, token}` REQUIRED on an approve/reject
 * ControlRequest, so a token-less decision cannot be constructed at all. The adapter now
 * applies decisions for real, by spending the token on the same guarded decide route —
 * no token-less path was added on this side.
 */
test('control applies a decision when it carries real approval evidence', async () => {
  await withHarness(async (h) => {
    const tasks = createTelegramTaskService(adapterClient(h));
    const created = await h.post(
      '/tasks',
      intakeEnvelope({ updateId: 910, intent: 'email', goal: 'reply to the tuition enquiry' }),
    );
    const body = (await created.json()) as Record<string, unknown>;

    const message = await tasks.control({
      kind: 'approve',
      operator: TEST_DECIDER,
      taskId: String(body.task_id),
      approval: { approvalId: String(body.approval_id), token: String(body.approval_token) },
    });
    assert.match(message, /approved/i);

    const stored = await h.services.approvals.getApproval(String(body.approval_id));
    assert.ok(stored !== undefined);
    assert.equal(stored.state, 'approved');
    assert.equal(stored.decided_by, TEST_DECIDER);
    // The token never comes back out in the operator-facing message.
    assert.equal(message.includes(String(body.approval_token)), false);
  });
});

test('control refuses a decision whose evidence is wrong, self-issued, or absent', async () => {
  await withHarness(async (h) => {
    const tasks = createTelegramTaskService(adapterClient(h));
    const created = await h.post(
      '/tasks',
      intakeEnvelope({ updateId: 911, intent: 'email', goal: 'reply to the tuition enquiry' }),
    );
    const body = (await created.json()) as Record<string, unknown>;
    const approvalId = String(body.approval_id);

    // Right shape, wrong value.
    const wrongToken = await tasks.control({
      kind: 'approve',
      operator: TEST_DECIDER,
      taskId: String(body.task_id),
      approval: { approvalId, token: 'A'.repeat(String(body.approval_token).length) },
    });
    assert.match(wrongToken, /refused: token_mismatch/);

    // The requester still cannot approve their own request, evidence or not.
    const selfApproval = await tasks.control({
      kind: 'approve',
      operator: TEST_OPERATOR,
      taskId: String(body.task_id),
      approval: { approvalId, token: String(body.approval_token) },
    });
    assert.match(selfApproval, /refused: self_approval/);

    // A JavaScript caller ignoring the type gets a refusal, not a crash and not an approval.
    const noEvidence = await tasks.control({
      kind: 'approve',
      operator: TEST_DECIDER,
      taskId: String(body.task_id),
    } as unknown as Parameters<typeof tasks.control>[0]);
    assert.match(noEvidence, /requires its approval id and one-time token/);

    const stored = await h.services.approvals.getApproval(approvalId);
    assert.ok(stored !== undefined);
    assert.equal(stored.state, 'pending', 'no refused path may decide the approval');
  });
});
