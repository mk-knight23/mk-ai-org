/**
 * The approval-to-payload binding on the wired callback path.
 * Owner: Team E (E4 + E6).
 *
 * An approval issued for one payload must never be spendable on another, and a
 * payload hash we cannot determine must REFUSE rather than approve.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { handleUpdate } from './dispatcher.ts';
import { buildCallbackData, generateApprovalToken, payloadHash } from './approval-card.ts';
import { callbackUpdate, createHarness, makeApprovalRecord } from './test-doubles.ts';

// ---------------------------------------------------------------------------
// 6b. The approval is bound to the payload the executor actually holds
// ---------------------------------------------------------------------------

test('an approval is refused when the executor payload hash cannot be determined', async () => {
  const token = generateApprovalToken();
  const record = makeApprovalRecord({ token, requested_by: 'worker:opencode' });
  // No resolver value: the harness default reports "unknown".
  const harness = createHarness({ currentPayloadHash: () => null });
  harness.approvals.put(record);

  const outcome = await handleUpdate(
    callbackUpdate({ updateId: 51, queryId: 'cbq-unknown', data: buildCallbackData('approve', token) }),
    harness.deps,
  );
  assert.deepEqual(outcome, { kind: 'refused', reason: 'payload_mismatch' }, 'it failed OPEN');
  assert.equal(harness.tasks.controls().length, 0, 'an unverified approval reached the executor');
  assert.ok(
    harness.logs().some((entry) => entry.event === 'payload_hash_unavailable'),
    'the fail-closed refusal was not recorded',
  );
});

test('an approval is refused when the payload changed after the card was issued', async () => {
  const token = generateApprovalToken();
  const record = makeApprovalRecord({
    token,
    requested_by: 'worker:opencode',
    payload: { commit: 'abc123', target: 'production' },
  });
  const harness = createHarness({
    currentPayloadHash: () => payloadHash({ commit: 'deadbeef', target: 'production' }),
  });
  harness.approvals.put(record);

  const outcome = await handleUpdate(
    callbackUpdate({ updateId: 52, queryId: 'cbq-swap', data: buildCallbackData('approve', token) }),
    harness.deps,
  );
  assert.deepEqual(outcome, { kind: 'refused', reason: 'payload_mismatch' });
  assert.equal(harness.tasks.controls().length, 0, 'a swapped payload was approved');
});

test('an approval succeeds only when the executor still holds the approved payload', async () => {
  const token = generateApprovalToken();
  const payload = { commit: 'abc123', target: 'production' };
  const record = makeApprovalRecord({ token, requested_by: 'worker:opencode', payload });
  const harness = createHarness({ currentPayloadHash: () => payloadHash(payload) });
  harness.approvals.put(record);

  const outcome = await handleUpdate(
    callbackUpdate({ updateId: 53, queryId: 'cbq-match', data: buildCallbackData('approve', token) }),
    harness.deps,
  );
  assert.deepEqual(outcome, { kind: 'controlled', control: 'approve' });
  assert.equal(harness.tasks.controls().length, 1, 'the happy path is not vacuous');
});

test('a resolver that throws is treated as unknown, not as a match', async () => {
  const token = generateApprovalToken();
  const record = makeApprovalRecord({ token, requested_by: 'worker:opencode' });
  const harness = createHarness({
    currentPayloadHash: () => {
      throw new Error('database unreachable');
    },
  });
  harness.approvals.put(record);

  const outcome = await handleUpdate(
    callbackUpdate({ updateId: 54, queryId: 'cbq-throw', data: buildCallbackData('approve', token) }),
    harness.deps,
  );
  assert.deepEqual(outcome, { kind: 'refused', reason: 'payload_mismatch' });
  assert.equal(harness.tasks.controls().length, 0);
  assert.ok(harness.logs().some((entry) => entry.event === 'payload_hash_lookup_failed'));
});

test('a malformed resolver result is treated as unknown', async () => {
  for (const bogus of ['', 'not-a-hash', 'A'.repeat(64), 'abc123']) {
    const token = generateApprovalToken();
    const record = makeApprovalRecord({ token, requested_by: 'worker:opencode' });
    const harness = createHarness({ currentPayloadHash: () => bogus });
    harness.approvals.put(record);
    const outcome = await handleUpdate(
      callbackUpdate({ updateId: 55, queryId: `cbq-${bogus}`, data: buildCallbackData('approve', token) }),
      harness.deps,
    );
    assert.deepEqual(
      outcome,
      { kind: 'refused', reason: 'payload_mismatch' },
      `accepted a malformed hash: ${JSON.stringify(bogus)}`,
    );
  }
});

