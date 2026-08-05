/**
 * verifyCallback: one-time token verification, expiry, replay, payload binding,
 * authorization, and the no-self-approval rule.
 * Owner: Team E (E4).
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildCallbackData,
  generateApprovalToken,
  hashToken,
  payloadHash,
  verifyCallback,
} from './approval-card.ts';
import { createInMemoryApprovalStore, makeApprovalRecord } from './test-doubles.ts';

const OPERATOR = '111222333';
const ALLOWLIST = Object.freeze([OPERATOR]);

// ---------------------------------------------------------------------------
// Callback verification
// ---------------------------------------------------------------------------

test('a valid, fresh, non-self callback is accepted', async () => {
  const token = generateApprovalToken();
  const store = createInMemoryApprovalStore();
  store.put(makeApprovalRecord({ token }));
  const verdict = await verifyCallback({
    callbackData: buildCallbackData('approve', token),
    actorUserId: OPERATOR,
    allowlist: ALLOWLIST,
    store,
    now: new Date(),
  });
  assert.equal(verdict.ok, true);
  if (verdict.ok) {
    assert.equal(verdict.decision, 'approve');
    assert.equal(verdict.record.task_id, 'task-0001');
  }
});

test('an unknown token is not_found and a malformed one is token_mismatch', async () => {
  const store = createInMemoryApprovalStore();
  store.put(makeApprovalRecord({ token: generateApprovalToken() }));

  const unknown = await verifyCallback({
    callbackData: buildCallbackData('approve', generateApprovalToken()),
    actorUserId: OPERATOR,
    allowlist: ALLOWLIST,
    store,
    now: new Date(),
  });
  assert.deepEqual(unknown, { ok: false, reason: 'not_found' });

  const malformed = await verifyCallback({
    callbackData: 'nope',
    actorUserId: OPERATOR,
    allowlist: ALLOWLIST,
    store,
    now: new Date(),
  });
  assert.deepEqual(malformed, { ok: false, reason: 'token_mismatch' });
});

test('a non-allowlisted actor cannot use a valid button', async () => {
  const token = generateApprovalToken();
  const store = createInMemoryApprovalStore();
  store.put(makeApprovalRecord({ token }));
  const verdict = await verifyCallback({
    callbackData: buildCallbackData('approve', token),
    actorUserId: '999999999',
    allowlist: ALLOWLIST,
    store,
    now: new Date(),
  });
  assert.deepEqual(verdict, { ok: false, reason: 'unauthorized_user' });
});

test('an expired approval is refused', async () => {
  const token = generateApprovalToken();
  const store = createInMemoryApprovalStore();
  store.put(
    makeApprovalRecord({ token, expires_at: new Date('2026-08-04T12:00:00.000Z').toISOString() }),
  );
  const verdict = await verifyCallback({
    callbackData: buildCallbackData('approve', token),
    actorUserId: OPERATOR,
    allowlist: ALLOWLIST,
    store,
    now: new Date('2026-08-04T12:15:01.000Z'),
  });
  assert.deepEqual(verdict, { ok: false, reason: 'expired' });
});

test('a token cannot be replayed once the approval is decided', async () => {
  const token = generateApprovalToken();
  const store = createInMemoryApprovalStore();
  const record = makeApprovalRecord({ token });
  store.put(record);

  const first = await verifyCallback({
    callbackData: buildCallbackData('approve', token),
    actorUserId: OPERATOR,
    allowlist: ALLOWLIST,
    store,
    now: new Date(),
  });
  assert.equal(first.ok, true);

  store.setState(record.id, 'consumed', OPERATOR);

  const second = await verifyCallback({
    callbackData: buildCallbackData('approve', token),
    actorUserId: OPERATOR,
    allowlist: ALLOWLIST,
    store,
    now: new Date(),
  });
  assert.deepEqual(second, { ok: false, reason: 'already_decided' });
});

test('a payload that changed after issuance is refused', async () => {
  const token = generateApprovalToken();
  const store = createInMemoryApprovalStore();
  store.put(makeApprovalRecord({ token, payload: { target: 'staging' } }));
  const verdict = await verifyCallback({
    callbackData: buildCallbackData('approve', token),
    actorUserId: OPERATOR,
    allowlist: ALLOWLIST,
    store,
    now: new Date(),
    currentPayloadHash: payloadHash({ target: 'production' }),
  });
  assert.deepEqual(verdict, { ok: false, reason: 'payload_mismatch' });
});

test('the requester can never approve their own request', async () => {
  const token = generateApprovalToken();
  const store = createInMemoryApprovalStore();
  store.put(makeApprovalRecord({ token, requested_by: OPERATOR }));
  const verdict = await verifyCallback({
    callbackData: buildCallbackData('approve', token),
    actorUserId: OPERATOR,
    allowlist: ALLOWLIST,
    store,
    now: new Date(),
  });
  assert.deepEqual(verdict, { ok: false, reason: 'self_approval' });
});

test('flipping one character of a token invalidates it', async () => {
  const token = generateApprovalToken();
  const store = createInMemoryApprovalStore();
  store.put(makeApprovalRecord({ token }));
  const flipped = `${token.slice(0, -1)}${token.endsWith('A') ? 'B' : 'A'}`;
  assert.notEqual(hashToken(flipped), hashToken(token));
  const verdict = await verifyCallback({
    callbackData: buildCallbackData('approve', flipped),
    actorUserId: OPERATOR,
    allowlist: ALLOWLIST,
    store,
    now: new Date(),
  });
  assert.deepEqual(verdict, { ok: false, reason: 'not_found' });
});
