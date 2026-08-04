import test from 'node:test';
import assert from 'node:assert/strict';
import { APPROVAL_TTL_SECONDS } from '../contracts/approval.ts';
import { ApprovalService, digestsMatch } from './approval-service.ts';
import { canonicalHash, sha256Hex } from './canonical-json.ts';
import { listAuditForTask } from './event-store.ts';
import { TaskService } from './task-service.ts';
import { createHarness, taskInput } from './test-support.ts';
import type { Harness } from './test-support.ts';

const REQUESTER = 'telegram:1001';
const APPROVER = 'telegram:2002';

interface Fixture {
  readonly harness: Harness;
  readonly approvals: ApprovalService;
  readonly taskId: string;
}

function setup(authorizedDeciders?: readonly string[]): Fixture {
  const harness = createHarness();
  const tasks = new TaskService({ client: harness.client, clock: harness.clock, ids: harness.ids });
  const task = tasks.createTask(
    taskInput({ intent: 'email', risk: 'high', operator: REQUESTER }) as never,
  );
  const approvals = new ApprovalService({
    client: harness.client,
    clock: harness.clock,
    ids: harness.ids,
    authorizedDeciders,
  });
  return { harness, approvals, taskId: task.id };
}

const PAYLOAD = Object.freeze({
  to: 'newlead@example.test',
  subject: 'Following up',
  body: 'Hello there',
});

function request(fixture: Fixture, payload: unknown = PAYLOAD, requestedBy = REQUESTER) {
  return fixture.approvals.requestApproval({
    taskId: fixture.taskId,
    action: 'email_new_recipient',
    description: 'send a first-contact email to newlead@example.test',
    payload,
    requestedBy,
  });
}

test('requestApproval returns a raw token but stores only its sha256', () => {
  // Arrange
  const fixture = setup();

  // Act
  const { approval, token } = request(fixture);

  // Assert
  assert.equal(token.length, 64, 'a 32-byte token is 64 hex characters');
  assert.match(token, /^[0-9a-f]{64}$/);
  assert.equal(approval.token_hash, sha256Hex(token));
  assert.notEqual(approval.token_hash, token);
  const rawRow = fixture.harness.client.get<Record<string, unknown>>(
    'SELECT * FROM approvals WHERE id = ?',
    [approval.id],
  );
  assert.ok(
    !Object.values(rawRow ?? {}).some((value) => value === token),
    'the raw token must appear in no column',
  );
  fixture.harness.dispose();
});

test('requestApproval binds the approval to the canonical payload hash', () => {
  // Arrange
  const fixture = setup();

  // Act: same data, different key order.
  const { approval } = request(fixture, { subject: 'Following up', body: 'Hello there', to: 'newlead@example.test' });

  // Assert
  assert.equal(approval.payload_hash, canonicalHash(PAYLOAD));
  assert.equal(approval.state, 'pending');
  assert.equal(
    Date.parse(approval.expires_at) - Date.parse(approval.created_at),
    APPROVAL_TTL_SECONDS * 1000,
  );
  fixture.harness.dispose();
});

test('a valid decision by a different operator approves the request and is audited', () => {
  // Arrange
  const fixture = setup();
  const { approval, token } = request(fixture);

  // Act
  const outcome = fixture.approvals.decide({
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
  const summaries = listAuditForTask(fixture.harness.client, fixture.taskId).map((r) => r.summary);
  assert.ok(summaries.some((s) => s.includes('approval approved for email_new_recipient')));
  fixture.harness.dispose();
});

test('replaying a spent token on an already-decided approval is refused', () => {
  // Arrange
  const fixture = setup();
  const { approval, token } = request(fixture);
  const first = fixture.approvals.decide({
    approvalId: approval.id,
    token,
    payloadAtDecisionTime: PAYLOAD,
    decidedBy: APPROVER,
    decision: 'approve',
  });
  assert.equal(first.ok, true);

  // Act
  const replay = fixture.approvals.decide({
    approvalId: approval.id,
    token,
    payloadAtDecisionTime: PAYLOAD,
    decidedBy: APPROVER,
    decision: 'approve',
  });

  // Assert
  assert.equal(replay.ok, false);
  assert.equal(replay.ok === false ? replay.reason : null, 'already_decided');
  fixture.harness.dispose();
});

test('self-approval by the requester is refused', () => {
  // Arrange
  const fixture = setup();
  const { approval, token } = request(fixture);

  // Act
  const outcome = fixture.approvals.decide({
    approvalId: approval.id,
    token,
    payloadAtDecisionTime: PAYLOAD,
    decidedBy: REQUESTER,
    decision: 'approve',
  });

  // Assert
  assert.equal(outcome.ok, false);
  assert.equal(outcome.ok === false ? outcome.reason : null, 'self_approval');
  assert.equal(fixture.approvals.getApproval(approval.id)?.state, 'pending');
  fixture.harness.dispose();
});

test('a payload changed after the request is refused as payload_mismatch', () => {
  // Arrange
  const fixture = setup();
  const { approval, token } = request(fixture);

  // Act: the executor now holds a different recipient.
  const outcome = fixture.approvals.decide({
    approvalId: approval.id,
    token,
    payloadAtDecisionTime: { ...PAYLOAD, to: 'attacker@example.test' },
    decidedBy: APPROVER,
    decision: 'approve',
  });

  // Assert
  assert.equal(outcome.ok, false);
  assert.equal(outcome.ok === false ? outcome.reason : null, 'payload_mismatch');
  assert.equal(fixture.approvals.getApproval(approval.id)?.state, 'pending');
  fixture.harness.dispose();
});

test('a wrong token is refused as token_mismatch', () => {
  // Arrange
  const fixture = setup();
  const { approval } = request(fixture);

  // Act
  const outcome = fixture.approvals.decide({
    approvalId: approval.id,
    token: 'f'.repeat(64),
    payloadAtDecisionTime: PAYLOAD,
    decidedBy: APPROVER,
    decision: 'approve',
  });

  // Assert
  assert.equal(outcome.ok, false);
  assert.equal(outcome.ok === false ? outcome.reason : null, 'token_mismatch');
  fixture.harness.dispose();
});

test('an approval past its TTL is refused as expired and marked expired', () => {
  // Arrange
  const fixture = setup();
  const { approval, token } = request(fixture);

  // Act
  fixture.harness.clock.advanceSeconds(APPROVAL_TTL_SECONDS + 1);
  const outcome = fixture.approvals.decide({
    approvalId: approval.id,
    token,
    payloadAtDecisionTime: PAYLOAD,
    decidedBy: APPROVER,
    decision: 'approve',
  });

  // Assert
  assert.equal(outcome.ok, false);
  assert.equal(outcome.ok === false ? outcome.reason : null, 'expired');
  assert.equal(fixture.approvals.getApproval(approval.id)?.state, 'expired');
  fixture.harness.dispose();
});

test('an unknown approval id is refused as not_found', () => {
  // Arrange
  const fixture = setup();

  // Act
  const outcome = fixture.approvals.decide({
    approvalId: '00000000-0000-4000-8000-000000000000',
    token: 'a'.repeat(64),
    payloadAtDecisionTime: PAYLOAD,
    decidedBy: APPROVER,
    decision: 'approve',
  });

  // Assert
  assert.equal(outcome.ok, false);
  assert.equal(outcome.ok === false ? outcome.reason : null, 'not_found');
  fixture.harness.dispose();
});

test('a decider outside the allowlist is refused as unauthorized_user', () => {
  // Arrange
  const fixture = setup([APPROVER]);
  const { approval, token } = request(fixture);

  // Act
  const outcome = fixture.approvals.decide({
    approvalId: approval.id,
    token,
    payloadAtDecisionTime: PAYLOAD,
    decidedBy: 'telegram:9999',
    decision: 'approve',
  });

  // Assert
  assert.equal(outcome.ok, false);
  assert.equal(outcome.ok === false ? outcome.reason : null, 'unauthorized_user');
  fixture.harness.dispose();
});

test('a rejection is recorded as rejected with its reason', () => {
  // Arrange
  const fixture = setup();
  const { approval, token } = request(fixture);

  // Act
  const outcome = fixture.approvals.decide({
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
  fixture.harness.dispose();
});

test('consume marks an approved token as consumed exactly once', () => {
  // Arrange
  const fixture = setup();
  const { approval, token } = request(fixture);
  fixture.approvals.decide({
    approvalId: approval.id,
    token,
    payloadAtDecisionTime: PAYLOAD,
    decidedBy: APPROVER,
    decision: 'approve',
  });

  // Act
  const first = fixture.approvals.consume(approval.id, token, PAYLOAD);
  const second = fixture.approvals.consume(approval.id, token, PAYLOAD);

  // Assert
  assert.equal(first.ok, true);
  assert.equal(first.ok === true ? first.approval.state : null, 'consumed');
  assert.equal(second.ok, false);
  assert.equal(second.ok === false ? second.reason : null, 'already_decided');
  fixture.harness.dispose();
});

test('consume refuses a payload that changed between approval and execution', () => {
  // Arrange
  const fixture = setup();
  const { approval, token } = request(fixture);
  fixture.approvals.decide({
    approvalId: approval.id,
    token,
    payloadAtDecisionTime: PAYLOAD,
    decidedBy: APPROVER,
    decision: 'approve',
  });

  // Act
  const outcome = fixture.approvals.consume(approval.id, token, { ...PAYLOAD, body: 'swapped' });

  // Assert
  assert.equal(outcome.ok, false);
  assert.equal(outcome.ok === false ? outcome.reason : null, 'payload_mismatch');
  assert.equal(fixture.approvals.getApproval(approval.id)?.state, 'approved');
  fixture.harness.dispose();
});

test('expireStale sweeps only pending approvals whose TTL has elapsed', () => {
  // Arrange
  const fixture = setup();
  const stale = request(fixture);
  fixture.harness.clock.advanceSeconds(APPROVAL_TTL_SECONDS + 1);
  const fresh = request(fixture, { to: 'other@example.test' });

  // Act
  const swept = fixture.approvals.expireStale();

  // Assert
  assert.equal(swept, 1);
  assert.equal(fixture.approvals.getApproval(stale.approval.id)?.state, 'expired');
  assert.equal(fixture.approvals.getApproval(fresh.approval.id)?.state, 'pending');
  fixture.harness.dispose();
});

test('digestsMatch compares equal-length digests and rejects mismatched lengths', () => {
  // Act / Assert
  assert.equal(digestsMatch(sha256Hex('a'), sha256Hex('a')), true);
  assert.equal(digestsMatch(sha256Hex('a'), sha256Hex('b')), false);
  assert.equal(digestsMatch('abcd', sha256Hex('a')), false);
  assert.equal(digestsMatch('', ''), false);
});

test('the database itself refuses a self-approval row', () => {
  // Arrange
  const fixture = setup();

  // Act / Assert: the CHECK constraint is a backstop for any future writer that
  // bypasses ApprovalService.
  assert.throws(
    () =>
      fixture.harness.client.run(
        `INSERT INTO approvals (id, task_id, action, description, payload_hash, token_hash, state,
           requested_by, decided_by, reason, created_at, expires_at, decided_at)
         VALUES ('a1', ?, 'payment', 'd', ?, ?, 'approved', 'user-1', 'user-1', NULL, '2026-08-04', '2026-08-04', '2026-08-04')`,
        [fixture.taskId, '0'.repeat(64), '1'.repeat(64)],
      ),
    /CHECK constraint failed/,
  );
  fixture.harness.dispose();
});
