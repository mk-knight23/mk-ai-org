/**
 * Contract 4 over real HTTP: the approval round trip, the payload binding, and the
 * fail-closed payload-hash resolver the Telegram layer depends on.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { APPROVAL_TOKEN_CHARS, isWellFormedApprovalToken } from '../core/approval-service.ts';
import { UNRESOLVABLE_PAYLOAD_HASH } from './routes.ts';
import {
  TEST_DECIDER,
  TEST_OPERATOR,
  countRows,
  intakeEnvelope,
  withHarness,
} from './test-support.ts';
import type { Harness } from './test-support.ts';

interface Gate {
  readonly taskId: string;
  readonly approvalId: string;
  readonly token: string;
}

/** An email-intent intake, which parks behind an approval and mints one token. */
async function gate(h: Harness, updateId: number): Promise<Gate> {
  const response = await h.post(
    '/tasks',
    intakeEnvelope({ updateId, intent: 'email', goal: 'reply to the tuition enquiry' }),
  );
  assert.equal(response.status, 201);
  const body = (await response.json()) as Record<string, unknown>;
  return {
    taskId: String(body.task_id),
    approvalId: String(body.approval_id),
    token: String(body.approval_token),
  };
}

test('a different allowlisted operator can approve, and the decision is recorded', async () => {
  await withHarness(async (h) => {
    const g = await gate(h, 31);
    const response = await h.post(`/approvals/${g.approvalId}/decide`, {
      token: g.token,
      decision: 'approve',
      decided_by: TEST_DECIDER,
      reason: 'checked the recipient',
    });
    assert.equal(response.status, 200);
    const body = (await response.json()) as Record<string, unknown>;
    assert.equal(body.state, 'approved');
    assert.equal(body.decided_by, TEST_DECIDER);
    assert.equal(body.requested_by, TEST_OPERATOR);
    // No token and no token hash ever leaves the service.
    assert.equal(body.token, undefined);
    assert.equal(body.token_hash, undefined);
    assert.equal(body.approval_token, undefined);
  });
});

test('the requester cannot decide their own approval', async () => {
  await withHarness(async (h) => {
    const g = await gate(h, 32);
    const response = await h.post(`/approvals/${g.approvalId}/decide`, {
      token: g.token,
      decision: 'approve',
      decided_by: TEST_OPERATOR,
    });
    assert.equal(response.status, 403);
    assert.equal(((await response.json()) as Record<string, unknown>).reason, 'self_approval');

    const stored = await h.services.approvals.getApproval(g.approvalId);
    assert.ok(stored !== undefined);
    assert.equal(stored.state, 'pending');
  });
});

test('a decider outside TELEGRAM_ALLOWED_USER_IDS is refused', async () => {
  await withHarness(async (h) => {
    const g = await gate(h, 33);
    const response = await h.post(`/approvals/${g.approvalId}/decide`, {
      token: g.token,
      decision: 'approve',
      decided_by: '99999999',
    });
    assert.equal(response.status, 403);
    assert.equal(((await response.json()) as Record<string, unknown>).reason, 'unauthorized_user');
  });
});

/**
 * The forged token is built to core's real shape (D-0008 base64url,
 * APPROVAL_TOKEN_CHARS long) and asserted well-formed BEFORE it is presented, so the
 * refusal can only be about its value. A fixture of the wrong shape would be rejected
 * for its length and would pass this test for the wrong reason.
 */
test('a wrong token of the correct shape is refused, and the approval stays pending', async () => {
  await withHarness(async (h) => {
    const g = await gate(h, 34);
    const forged = 'A'.repeat(APPROVAL_TOKEN_CHARS);
    assert.equal(forged.length, g.token.length, 'the forgery must match a real token length');
    assert.equal(isWellFormedApprovalToken(forged), true, 'the forgery must be shape-valid');
    assert.notEqual(forged, g.token);

    const response = await h.post(`/approvals/${g.approvalId}/decide`, {
      token: forged,
      decision: 'approve',
      decided_by: TEST_DECIDER,
    });
    assert.equal(response.status, 403);
    assert.equal(((await response.json()) as Record<string, unknown>).reason, 'token_mismatch');
    const stored = await h.services.approvals.getApproval(g.approvalId);
    assert.ok(stored !== undefined);
    assert.equal(stored.state, 'pending');

    // A malformed token is refused too, and never as a different reason.
    const malformed = await h.post(`/approvals/${g.approvalId}/decide`, {
      token: 'not-a-token',
      decision: 'approve',
      decided_by: TEST_DECIDER,
    });
    assert.equal(malformed.status, 403);
    assert.equal(((await malformed.json()) as Record<string, unknown>).reason, 'token_mismatch');
  });
});

test('approving one payload approves nothing else: a changed goal is a payload_mismatch', async () => {
  await withHarness(async (h) => {
    const g = await gate(h, 35);
    // Someone swaps what would actually run after the operator was shown the card.
    await h.services.client.run('UPDATE tasks SET goal = ? WHERE id = ?', [
      'email a different recipient entirely',
      g.taskId,
    ]);

    const response = await h.post(`/approvals/${g.approvalId}/decide`, {
      token: g.token,
      decision: 'approve',
      decided_by: TEST_DECIDER,
    });
    assert.equal(response.status, 409);
    assert.equal(((await response.json()) as Record<string, unknown>).reason, 'payload_mismatch');
  });
});

test('a token is single use: the second decision is refused', async () => {
  await withHarness(async (h) => {
    const g = await gate(h, 36);
    const first = await h.post(`/approvals/${g.approvalId}/decide`, {
      token: g.token,
      decision: 'approve',
      decided_by: TEST_DECIDER,
    });
    assert.equal(first.status, 200);
    const second = await h.post(`/approvals/${g.approvalId}/decide`, {
      token: g.token,
      decision: 'reject',
      decided_by: TEST_DECIDER,
    });
    assert.equal(second.status, 409);
    assert.equal(((await second.json()) as Record<string, unknown>).reason, 'already_decided');
  });
});

test('payload-hash returns the FULL bound hash and reports a match', async () => {
  await withHarness(async (h) => {
    const g = await gate(h, 37);
    const response = await h.get(`/approvals/${g.approvalId}/payload-hash`);
    assert.equal(response.status, 200);
    const body = (await response.json()) as Record<string, unknown>;

    assert.equal(body.matches, true);
    assert.equal(String(body.payload_hash).length, 64, 'a truncated hash is a collidable hash');
    assert.equal(body.payload_hash, body.bound_payload_hash);
  });
});

test('payload-hash fails closed for an unknown approval id', async () => {
  await withHarness(async (h) => {
    const response = await h.get('/approvals/00000000-0000-4000-8000-000000000000/payload-hash');
    assert.equal(response.status, 404);
    const body = (await response.json()) as Record<string, unknown>;

    assert.equal(body.ok, false);
    assert.equal(body.matches, false);
    // Not null: a resolver that treats null as "no binding required" must still refuse.
    assert.notEqual(body.payload_hash, null);
    assert.equal(body.payload_hash, UNRESOLVABLE_PAYLOAD_HASH);
    assert.notEqual(String(body.payload_hash).length, 64);
  });
});

test('payload-hash reports a mismatch once the underlying task changes', async () => {
  await withHarness(async (h) => {
    const g = await gate(h, 38);
    await h.services.client.run('UPDATE tasks SET goal = ? WHERE id = ?', ['something else', g.taskId]);
    const response = await h.get(`/approvals/${g.approvalId}/payload-hash`);
    assert.equal(response.status, 200);
    const body = (await response.json()) as Record<string, unknown>;
    assert.equal(body.matches, false);
    assert.notEqual(body.payload_hash, body.bound_payload_hash);
  });
});

test('POST /approvals binds to the stored task, not to a caller-supplied payload', async () => {
  await withHarness(async (h) => {
    const created = await h.post('/tasks', intakeEnvelope({ updateId: 39 }));
    const taskId = String(((await created.json()) as Record<string, unknown>).task_id);

    const response = await h.post('/approvals', {
      task_id: taskId,
      action: 'production_deploy',
      requested_by: TEST_OPERATOR,
      description: 'deploy the tuition page',
      ttl_seconds: 900,
      // A caller trying to choose its own binding is simply ignored.
      payload: { goal: 'something the operator never saw' },
    });
    assert.equal(response.status, 201);
    const body = (await response.json()) as Record<string, unknown>;
    assert.equal(typeof body.approval_token, 'string');
    assert.equal(await countRows(h, 'approvals'), 1);

    const hash = await h.get(`/approvals/${String(body.approval_id)}/payload-hash`);
    const hashBody = (await hash.json()) as Record<string, unknown>;
    assert.equal(hashBody.matches, true);
    assert.equal(hashBody.bound_payload_hash, body.payload_hash);
  });
});

test('POST /approvals refuses an action outside ACTIONS_REQUIRING_APPROVAL', async () => {
  await withHarness(async (h) => {
    const created = await h.post('/tasks', intakeEnvelope({ updateId: 40 }));
    const taskId = String(((await created.json()) as Record<string, unknown>).task_id);
    const response = await h.post('/approvals', {
      task_id: taskId,
      action: 'do_whatever_you_like',
      requested_by: TEST_OPERATOR,
      description: 'nope',
    });
    assert.equal(response.status, 400);
    assert.equal(await countRows(h, 'approvals'), 0);
  });
});
