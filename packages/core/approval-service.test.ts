/**
 * Approval decision lifecycle: request, decide, consume, expire.
 *
 * Token encoding, shape and the Telegram transport seam live in approval-token.test.ts.
 * Every rejection path here is asserted against an ApprovalFailureReason from the frozen
 * contract rather than a message string.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { APPROVAL_TTL_SECONDS } from '../contracts/approval.ts';
import { APPROVAL_TOKEN_CHARS } from './approval-service.ts';
import { canonicalHash } from './canonical-json.ts';
import { listAuditForTask } from './event-store.ts';
import {
  FIXTURE_APPROVAL_PAYLOAD as PAYLOAD,
  FIXTURE_APPROVER as APPROVER,
  FIXTURE_REQUESTER as REQUESTER,
  createApprovalFixture as setup,
  requestFixtureApproval as request,
} from './test-support.ts';

test('requestApproval binds the approval to the canonical payload hash', async () => {
  // Arrange
  const fixture = await setup();

  // Act: same data, different key order.
  const { approval } = await request(fixture, {
    subject: 'Following up',
    body: 'Hello there',
    to: 'newlead@example.test',
  });

  // Assert
  assert.equal(approval.payload_hash, canonicalHash(PAYLOAD));
  assert.equal(approval.state, 'pending');
  assert.equal(
    Date.parse(approval.expires_at) - Date.parse(approval.created_at),
    APPROVAL_TTL_SECONDS * 1000,
  );
  await fixture.harness.dispose();
});

test('a valid decision by a different operator approves the request and is audited', async () => {
  // Arrange
  const fixture = await setup();
  const { approval, token } = await request(fixture);

  // Act
  const outcome = await fixture.approvals.decide({
    approvalId: approval.id,
    token,
    payloadAtDecisionTime: PAYLOAD,
    decidedBy: APPROVER,
    decision: 'approve',
    reason: 'checked the recipient',
  });

  // Assert
  assert.equal(outcome.ok, true);
  assert.equal(outcome.ok === true ? outcome.approval.state : null, 'approved');
  assert.equal(outcome.ok === true ? outcome.approval.decided_by : null, APPROVER);
  const summaries = (await listAuditForTask(fixture.harness.client, fixture.taskId)).map((r) => r.summary);
  assert.ok(summaries.some((s) => s.includes('approval approved for email_new_recipient')));
  await fixture.harness.dispose();
});

test('replaying a spent token on an already-decided approval is refused', async () => {
  // Arrange
  const fixture = await setup();
  const { approval, token } = await request(fixture);
  const first = await fixture.approvals.decide({
    approvalId: approval.id,
    token,
    payloadAtDecisionTime: PAYLOAD,
    decidedBy: APPROVER,
    decision: 'approve',
  });
  assert.equal(first.ok, true);

  // Act
  const replay = await fixture.approvals.decide({
    approvalId: approval.id,
    token,
    payloadAtDecisionTime: PAYLOAD,
    decidedBy: APPROVER,
    decision: 'approve',
  });

  // Assert
  assert.equal(replay.ok, false);
  assert.equal(replay.ok === false ? replay.reason : null, 'already_decided');
  await fixture.harness.dispose();
});

test('self-approval by the requester is refused', async () => {
  // Arrange
  const fixture = await setup();
  const { approval, token } = await request(fixture);

  // Act
  const outcome = await fixture.approvals.decide({
    approvalId: approval.id,
    token,
    payloadAtDecisionTime: PAYLOAD,
    decidedBy: REQUESTER,
    decision: 'approve',
  });

  // Assert
  assert.equal(outcome.ok, false);
  assert.equal(outcome.ok === false ? outcome.reason : null, 'self_approval');
  assert.equal((await fixture.approvals.getApproval(approval.id))?.state, 'pending');
  await fixture.harness.dispose();
});

test('a payload changed after the request is refused as payload_mismatch', async () => {
  // Arrange
  const fixture = await setup();
  const { approval, token } = await request(fixture);

  // Act: the executor now holds a different recipient.
  const outcome = await fixture.approvals.decide({
    approvalId: approval.id,
    token,
    payloadAtDecisionTime: { ...PAYLOAD, to: 'attacker@example.test' },
    decidedBy: APPROVER,
    decision: 'approve',
  });

  // Assert
  assert.equal(outcome.ok, false);
  assert.equal(outcome.ok === false ? outcome.reason : null, 'payload_mismatch');
  assert.equal((await fixture.approvals.getApproval(approval.id))?.state, 'pending');
  await fixture.harness.dispose();
});

test('a wrong token is refused as token_mismatch', async () => {
  // Arrange
  const fixture = await setup();
  const { approval } = await request(fixture);

  // Act: correctly shaped but wrong token.
  const outcome = await fixture.approvals.decide({
    approvalId: approval.id,
    token: 'A'.repeat(APPROVAL_TOKEN_CHARS),
    payloadAtDecisionTime: PAYLOAD,
    decidedBy: APPROVER,
    decision: 'approve',
  });

  // Assert
  assert.equal(outcome.ok, false);
  assert.equal(outcome.ok === false ? outcome.reason : null, 'token_mismatch');
  await fixture.harness.dispose();
});

test('an approval past its TTL is refused as expired and marked expired', async () => {
  // Arrange
  const fixture = await setup();
  const { approval, token } = await request(fixture);

  // Act
  fixture.harness.clock.advanceSeconds(APPROVAL_TTL_SECONDS + 1);
  const outcome = await fixture.approvals.decide({
    approvalId: approval.id,
    token,
    payloadAtDecisionTime: PAYLOAD,
    decidedBy: APPROVER,
    decision: 'approve',
  });

  // Assert
  assert.equal(outcome.ok, false);
  assert.equal(outcome.ok === false ? outcome.reason : null, 'expired');
  assert.equal((await fixture.approvals.getApproval(approval.id))?.state, 'expired');
  await fixture.harness.dispose();
});

test('an unknown approval id is refused as not_found', async () => {
  // Arrange
  const fixture = await setup();

  // Act
  const outcome = await fixture.approvals.decide({
    approvalId: '00000000-0000-4000-8000-000000000000',
    token: 'a'.repeat(APPROVAL_TOKEN_CHARS),
    payloadAtDecisionTime: PAYLOAD,
    decidedBy: APPROVER,
    decision: 'approve',
  });

  // Assert
  assert.equal(outcome.ok, false);
  assert.equal(outcome.ok === false ? outcome.reason : null, 'not_found');
  await fixture.harness.dispose();
});

test('a decider outside the allowlist is refused as unauthorized_user', async () => {
  // Arrange
  const fixture = await setup([APPROVER]);
  const { approval, token } = await request(fixture);

  // Act
  const outcome = await fixture.approvals.decide({
    approvalId: approval.id,
    token,
    payloadAtDecisionTime: PAYLOAD,
    decidedBy: 'telegram:9999',
    decision: 'approve',
  });

  // Assert
  assert.equal(outcome.ok, false);
  assert.equal(outcome.ok === false ? outcome.reason : null, 'unauthorized_user');
  await fixture.harness.dispose();
});

test('a rejection is recorded as rejected with its reason', async () => {
  // Arrange
  const fixture = await setup();
  const { approval, token } = await request(fixture);

  // Act
  const outcome = await fixture.approvals.decide({
    approvalId: approval.id,
    token,
    payloadAtDecisionTime: PAYLOAD,
    decidedBy: APPROVER,
    decision: 'reject',
    reason: 'wrong recipient',
  });

  // Assert
  assert.equal(outcome.ok, true);
  assert.equal(outcome.ok === true ? outcome.approval.state : null, 'rejected');
  assert.equal(outcome.ok === true ? outcome.approval.reason : null, 'wrong recipient');
  await fixture.harness.dispose();
});

test('consume marks an approved token as consumed exactly once', async () => {
  // Arrange
  const fixture = await setup();
  const { approval, token } = await request(fixture);
  await fixture.approvals.decide({
    approvalId: approval.id,
    token,
    payloadAtDecisionTime: PAYLOAD,
    decidedBy: APPROVER,
    decision: 'approve',
  });

  // Act
  const first = await fixture.approvals.consume(approval.id, token, PAYLOAD);
  const second = await fixture.approvals.consume(approval.id, token, PAYLOAD);

  // Assert
  assert.equal(first.ok, true);
  assert.equal(first.ok === true ? first.approval.state : null, 'consumed');
  assert.equal(second.ok, false);
  assert.equal(second.ok === false ? second.reason : null, 'already_decided');
  await fixture.harness.dispose();
});

test('consume refuses a payload that changed between approval and execution', async () => {
  // Arrange
  const fixture = await setup();
  const { approval, token } = await request(fixture);
  await fixture.approvals.decide({
    approvalId: approval.id,
    token,
    payloadAtDecisionTime: PAYLOAD,
    decidedBy: APPROVER,
    decision: 'approve',
  });

  // Act
  const outcome = await fixture.approvals.consume(approval.id, token, { ...PAYLOAD, body: 'swapped' });

  // Assert
  assert.equal(outcome.ok, false);
  assert.equal(outcome.ok === false ? outcome.reason : null, 'payload_mismatch');
  assert.equal((await fixture.approvals.getApproval(approval.id))?.state, 'approved');
  await fixture.harness.dispose();
});

test('expireStale sweeps only pending approvals whose TTL has elapsed', async () => {
  // Arrange
  const fixture = await setup();
  const stale = await request(fixture);
  fixture.harness.clock.advanceSeconds(APPROVAL_TTL_SECONDS + 1);
  const fresh = await request(fixture, { to: 'other@example.test' });

  // Act
  const swept = await fixture.approvals.expireStale();

  // Assert
  assert.equal(swept, 1);
  assert.equal((await fixture.approvals.getApproval(stale.approval.id))?.state, 'expired');
  assert.equal((await fixture.approvals.getApproval(fresh.approval.id))?.state, 'pending');
  await fixture.harness.dispose();
});

test('the database itself refuses a self-approval row', async () => {
  // Arrange
  const fixture = await setup();

  // Act / Assert: the CHECK constraint is a backstop for any future writer that
  // bypasses ApprovalService.
  await assert.rejects(
    fixture.harness.client.run(
        `INSERT INTO approvals (id, task_id, action, description, payload_hash, token_hash, state,
           requested_by, decided_by, reason, created_at, expires_at, decided_at)
         VALUES ('a1', ?, 'payment', 'd', ?, ?, 'approved', 'user-1', 'user-1', NULL, '2026-08-04', '2026-08-04', '2026-08-04')`,
        [fixture.taskId, '0'.repeat(64), '1'.repeat(64)],
      ),
    /CHECK constraint failed/,
  );
  await fixture.harness.dispose();
});
