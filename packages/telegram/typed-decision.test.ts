/**
 * The typed `/approve` and `/reject` path — blocker B-17.
 * Owner: Team E (E4 + E5).
 *
 * The question these tests answer: can an operator's TYPED decision be honoured
 * end to end, and can a decision be applied WITHOUT a real one-time token?
 * The answers must be yes and never, respectively.
 *
 * Fixture discipline, learned the hard way when D-0008 changed the token
 * encoding: a forged token must be asserted WELL-FORMED before it is presented,
 * otherwise a shape check refuses it and the value comparison never runs — the
 * test then passes for the wrong reason and would keep passing if the value
 * check were deleted.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';

import { APPROVAL_FAILURE_REASONS, TOKEN_BYTES } from '../contracts/approval.ts';
import type { ApprovalRecord } from '../contracts/approval.ts';
import {
  APPROVAL_TOKEN_CHARS,
  APPROVAL_TOKEN_MAX_BYTES,
  isWellFormedApprovalToken,
} from '../core/approval-service.ts';
import { handleUpdate } from './dispatcher.ts';
import type {
  ApprovalControlRequest,
  ControlRequest,
  DispatchDeps,
  TaskService,
  UpdateOutcome,
} from './dispatcher.ts';
import {
  TELEGRAM_CALLBACK_DATA_MAX_BYTES,
  buildCallbackData,
  generateApprovalToken,
  hashToken,
  payloadHash,
} from './approval-card.ts';
import { TOKEN_REQUIRED_MESSAGE } from './decision-handler.ts';
import {
  TEST_OPERATOR,
  callbackUpdate,
  createHarness,
  makeApprovalRecord,
  messageUpdate,
} from './test-doubles.ts';
import type { TestHarness } from './test-doubles.ts';

const WORKER = 'worker:opencode';
const PAYLOAD = Object.freeze({ commit: 'abc123', target: 'production' });

interface Fixture {
  readonly harness: TestHarness;
  readonly record: ApprovalRecord;
  readonly token: string;
}

/** A pending approval whose bound payload is the one the executor still holds. */
function fixture(
  overrides: {
    readonly requested_by?: string;
    readonly expires_at?: string;
    readonly task_id?: string;
    readonly currentPayloadHash?: () => string | null;
  } = {},
): Fixture {
  const token = generateApprovalToken();
  const record = makeApprovalRecord({
    token,
    payload: PAYLOAD,
    requested_by: overrides.requested_by ?? WORKER,
    ...(overrides.expires_at === undefined ? {} : { expires_at: overrides.expires_at }),
    ...(overrides.task_id === undefined ? {} : { task_id: overrides.task_id }),
  });
  const harness = createHarness({
    currentPayloadHash: overrides.currentPayloadHash ?? (() => record.payload_hash),
  });
  harness.approvals.put(record);
  return { harness, record, token };
}

let nextUpdateId = 900;
function send(harness: TestHarness, text: string): Promise<UpdateOutcome> {
  nextUpdateId += 1;
  return handleUpdate(messageUpdate({ updateId: nextUpdateId, text }), harness.deps);
}

/** One character different, same length, same alphabet: refusable only on VALUE. */
function flipLastChar(token: string): string {
  const last = token.slice(-1);
  return token.slice(0, -1) + (last === 'A' ? 'B' : 'A');
}

// ---------------------------------------------------------------------------
// The happy path: a typed decision carries a real token to the decide surface.
// ---------------------------------------------------------------------------

test('a typed /approve with a valid token reaches the control surface WITH its token', async () => {
  const f = fixture();
  const outcome = await send(f.harness, `/approve ${f.record.task_id} ${f.token}`);

  assert.deepEqual(outcome, { kind: 'controlled', control: 'approve' });
  const controls = f.harness.tasks.controls();
  assert.equal(controls.length, 1, 'the typed approve did not reach the task service');

  const control = controls[0] as ApprovalControlRequest;
  assert.equal(control.kind, 'approve');
  assert.equal(control.operator, TEST_OPERATOR);
  assert.equal(control.taskId, f.record.task_id);
  assert.equal(control.viaCallback, false, 'a typed command is not a button press');
  // Everything POST /approvals/:id/decide needs, and the approval id comes from
  // the verified record rather than from anything the operator typed.
  assert.equal(control.approval.approvalId, f.record.id);
  assert.equal(control.approval.token, f.token);
  assert.equal(hashToken(control.approval.token), f.record.token_hash);
});

test('a typed /reject carries the token AND the reason', async () => {
  const f = fixture();
  const outcome = await send(
    f.harness,
    `/reject ${f.record.task_id} ${f.token} tone is wrong for this client`,
  );

  assert.deepEqual(outcome, { kind: 'controlled', control: 'reject' });
  const control = f.harness.tasks.controls()[0] as ApprovalControlRequest;
  assert.equal(control.kind, 'reject');
  assert.equal(control.reason, 'tone is wrong for this client');
  assert.equal(control.approval.token, f.token);
  assert.equal(control.approval.approvalId, f.record.id);
});

/**
 * The strongest form of "reaches the decide path": a task service that behaves
 * like `POST /approvals/:id/decide` — it looks the approval up by the id it was
 * given and spends the token against the stored hash. If the dispatcher handed
 * over the wrong id, no token, or the wrong token, this refuses.
 */
test('the token a typed command delivers is actually spendable on the decide contract', async () => {
  const f = fixture();
  const decided: string[] = [];

  const decideService: TaskService = Object.freeze({
    submit: async () => ({ task_id: 'unused', message: 'unused' }),
    report: async () => 'unused',
    control: async (input: ControlRequest): Promise<string> => {
      // The narrowing the union buys us: `input.approval` is only reachable —
      // and is non-optional — once the kind is known to be a decision.
      if (input.kind !== 'approve' && input.kind !== 'reject') return 'not a decision';
      const approval = f.harness.approvals.get(input.approval.approvalId);
      if (approval === undefined) return 'not_found';
      if (hashToken(input.approval.token) !== approval.token_hash) return 'token_mismatch';
      if (input.operator === approval.requested_by) return 'self_approval';
      decided.push(`${approval.id}:${input.kind}`);
      return `Approval ${approval.id} ${input.kind}d.`;
    },
  });

  const deps: DispatchDeps = { ...f.harness.deps, tasks: decideService };
  nextUpdateId += 1;
  const outcome = await handleUpdate(
    messageUpdate({ updateId: nextUpdateId, text: `/approve ${f.record.task_id} ${f.token}` }),
    deps,
  );

  assert.deepEqual(outcome, { kind: 'controlled', control: 'approve' });
  assert.deepEqual(decided, [`${f.record.id}:approve`], 'the decide contract refused the token');
});

// ---------------------------------------------------------------------------
// Refusals. Every reason below is from the frozen contract list.
// ---------------------------------------------------------------------------

test('a tampered token of the RIGHT shape is refused on its value, not its length', async () => {
  const f = fixture();
  const tampered = flipLastChar(f.token);

  // Without this assertion the next one could pass because the shape check
  // rejected the fixture, leaving the value comparison untested.
  assert.equal(tampered.length, f.token.length);
  assert.equal(isWellFormedApprovalToken(tampered), true, 'the forgery must be shape-valid');
  assert.notEqual(tampered, f.token);

  const outcome = await send(f.harness, `/approve ${f.record.task_id} ${tampered}`);
  assert.deepEqual(outcome, { kind: 'refused', reason: 'not_found' });
  assert.deepEqual(f.harness.tasks.controls(), [], 'a forged token reached the task service');
});

test('a wrong-SHAPE token is refused too — including the pre-D-0008 hex encoding', async () => {
  const hexToken = randomBytes(TOKEN_BYTES).toString('hex');
  assert.equal(
    isWellFormedApprovalToken(hexToken),
    false,
    'the hex form must not be accepted as a token after D-0008',
  );

  for (const bad of [hexToken, 'A'.repeat(APPROVAL_TOKEN_CHARS - 1), 'not-a-token']) {
    const f = fixture();
    const outcome = await send(f.harness, `/approve ${f.record.task_id} ${bad}`);
    assert.deepEqual(
      outcome,
      { kind: 'refused', reason: 'token_mismatch' },
      `a malformed token was not refused: length ${bad.length}`,
    );
    assert.deepEqual(f.harness.tasks.controls(), []);
  }
});

test('a genuine token belonging to ANOTHER task cannot be spent on the task named', async () => {
  const f = fixture({ task_id: 'task-real' });
  const outcome = await send(f.harness, `/approve task-other ${f.token}`);
  assert.deepEqual(outcome, { kind: 'refused', reason: 'token_mismatch' });
  assert.deepEqual(f.harness.tasks.controls(), []);
});

test('the typed path refuses self-approval, exactly as the button path does', async () => {
  const f = fixture({ requested_by: TEST_OPERATOR });
  const outcome = await send(f.harness, `/approve ${f.record.task_id} ${f.token}`);
  assert.deepEqual(outcome, { kind: 'refused', reason: 'self_approval' });
  assert.deepEqual(f.harness.tasks.controls(), []);
});

test('the typed path refuses an expired approval', async () => {
  const f = fixture({ expires_at: new Date(Date.now() - 1_000).toISOString() });
  const outcome = await send(f.harness, `/approve ${f.record.task_id} ${f.token}`);
  assert.deepEqual(outcome, { kind: 'refused', reason: 'expired' });
});

test('the typed path fails closed when the executor payload cannot be determined', async () => {
  const f = fixture({ currentPayloadHash: () => null });
  const outcome = await send(f.harness, `/approve ${f.record.task_id} ${f.token}`);
  assert.deepEqual(outcome, { kind: 'refused', reason: 'payload_mismatch' }, 'it failed OPEN');
  assert.ok(f.harness.logs().some((entry) => entry.event === 'payload_hash_unavailable'));
});

test('the typed path refuses a payload that changed after the approval was issued', async () => {
  const f = fixture({ currentPayloadHash: () => payloadHash({ commit: 'deadbeef' }) });
  const outcome = await send(f.harness, `/approve ${f.record.task_id} ${f.token}`);
  assert.deepEqual(outcome, { kind: 'refused', reason: 'payload_mismatch' });
  assert.deepEqual(f.harness.tasks.controls(), []);
});

test('a token-less /reject keeps its reason out of the task service entirely', async () => {
  const f = fixture();
  const outcome = await send(f.harness, `/reject ${f.record.task_id} the tone is wrong`);
  assert.deepEqual(outcome, { kind: 'refused', reason: 'token_mismatch' });
  assert.deepEqual(f.harness.tasks.controls(), []);
  assert.equal(f.harness.transport.texts().length, 1);
});

test('every refusal reason the typed path emits comes from the frozen contract list', async () => {
  const f = fixture({ currentPayloadHash: () => null });
  const attempts = [
    `/approve ${f.record.task_id}`,
    `/approve ${f.record.task_id} not-a-token`,
    `/approve ${f.record.task_id} ${flipLastChar(f.token)}`,
    `/approve ${f.record.task_id} ${f.token}`,
    `/reject ${f.record.task_id} no token here`,
  ];
  let seen = 0;
  for (const text of attempts) {
    const outcome = await send(f.harness, text);
    if (outcome.kind !== 'refused') continue;
    seen += 1;
    assert.ok(
      (APPROVAL_FAILURE_REASONS as readonly string[]).includes(outcome.reason),
      `"${outcome.reason}" is not an ApprovalFailureReason — a reason string was invented`,
    );
  }
  assert.equal(seen, attempts.length, 'a decision was applied that should have been refused');
});

// ---------------------------------------------------------------------------
// The token is a secret on this path too.
// ---------------------------------------------------------------------------

test('a typed token is never echoed back to the operator and never logged', async () => {
  for (const suffix of ['', ' extra words']) {
    const f = fixture();
    await send(f.harness, `/approve ${f.record.task_id} ${f.token}${suffix}`);
    for (const text of f.harness.transport.texts()) {
      assert.equal(text.includes(f.token), false, 'the reply echoed the one-time token');
    }
    for (const entry of f.harness.logs()) {
      assert.equal(
        JSON.stringify(entry).includes(f.token),
        false,
        'the one-time token was written to the log',
      );
    }
  }
});

test('the no-token refusal tells the operator to use the button and reveals nothing else', () => {
  assert.match(TOKEN_REQUIRED_MESSAGE, /button/i);
  assert.equal(/[A-Za-z0-9_-]{20,}/.test(TOKEN_REQUIRED_MESSAGE), false);
  // It must not describe what a valid token looks like: that is a hint to a guesser.
  assert.equal(/\b43\b|base64|hex|character/i.test(TOKEN_REQUIRED_MESSAGE), false);
});

test('a real token still fits the callback button, so both surfaces accept the same token', () => {
  const token = generateApprovalToken();
  assert.equal(isWellFormedApprovalToken(token), true);
  assert.ok(
    Buffer.byteLength(token, 'utf8') <= APPROVAL_TOKEN_MAX_BYTES,
    'the token outgrew the budget D-0008 sized for it',
  );
  assert.ok(
    Buffer.byteLength(buildCallbackData('approve', token), 'utf8') <=
      TELEGRAM_CALLBACK_DATA_MAX_BYTES,
    'the callback payload no longer fits Telegram callback_data',
  );
});

// ---------------------------------------------------------------------------
// The invariant behind the interface change, asserted on behaviour rather than
// on types: types are erased at runtime, so only this can fail a regression.
// ---------------------------------------------------------------------------

test('NO approve or reject ever reaches the task service without approval evidence', async () => {
  const f = fixture();
  const buttonHarness = createHarness({ currentPayloadHash: () => f.record.payload_hash });
  const buttonToken = generateApprovalToken();
  const buttonRecord = makeApprovalRecord({
    token: buttonToken,
    payload: PAYLOAD,
    requested_by: WORKER,
  });
  buttonHarness.approvals.put(buttonRecord);

  // Both surfaces, plus every refusable variation, in one sweep.
  await send(f.harness, `/approve ${f.record.task_id} ${f.token}`);
  await send(f.harness, `/reject ${f.record.task_id} ${f.token} no`);
  await send(f.harness, `/approve ${f.record.task_id}`);
  await send(f.harness, `/approve ${f.record.task_id} ${flipLastChar(f.token)}`);
  await handleUpdate(
    callbackUpdate({
      updateId: 1,
      queryId: 'cbq-evidence',
      data: buildCallbackData('approve', buttonToken),
    }),
    buttonHarness.deps,
  );

  const decisions = [...f.harness.tasks.controls(), ...buttonHarness.tasks.controls()].filter(
    (control) => control.kind === 'approve' || control.kind === 'reject',
  ) as readonly ApprovalControlRequest[];

  assert.ok(decisions.length >= 3, 'the sweep produced no decisions, so it proves nothing');
  for (const decision of decisions) {
    assert.ok(decision.approval !== undefined, `${decision.kind} carried no approval evidence`);
    assert.equal(isWellFormedApprovalToken(decision.approval.token), true);
    assert.ok(decision.approval.approvalId.length > 0);
  }
});
