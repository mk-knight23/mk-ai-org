/**
 * Dispatcher behaviour with no HTTP layer: allowlist, de-duplication, command
 * dispatch, refusals, and callback handling.
 * Owner: Team E (E1 + E5).
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { UNAUTHORIZED_MESSAGE } from './auth.ts';
import { escapeMarkdownV2 } from './formatter.ts';
import { handleUpdate } from './dispatcher.ts';
import { buildCallbackData, generateApprovalToken } from './approval-card.ts';
import {
  TEST_OPERATOR,
  callbackUpdate,
  createHarness,
  makeApprovalRecord,
  messageUpdate,
} from './test-doubles.ts';
import type { TestHarness } from './test-doubles.ts';

function eventNames(harness: TestHarness): readonly string[] {
  return harness.logs().map((entry) => entry.event);
}

// ---------------------------------------------------------------------------
// Dispatcher behaviour (no HTTP)
// ---------------------------------------------------------------------------

test('an empty allowlist refuses the real operator too', async () => {
  const harness = createHarness({ allowlist: [] });
  const outcome = await handleUpdate(messageUpdate({ updateId: 20, text: '/status' }), harness.deps);
  assert.equal(outcome.kind, 'unauthorized');
  assert.deepEqual(harness.transport.texts(), [escapeMarkdownV2(UNAUTHORIZED_MESSAGE)]);
});

test('a repeat offender is refused silently after the first reply', async () => {
  const harness = createHarness();
  for (let index = 0; index < 5; index += 1) {
    await handleUpdate(
      messageUpdate({ updateId: 30 + index, text: 'let me in', fromId: 555555555, chatId: 555555555 }),
      harness.deps,
    );
  }
  assert.equal(harness.transport.texts().length, 1, 'the bot became an outbound amplifier');
});

test('non-object and text-free updates are ignored safely', async () => {
  const harness = createHarness();
  for (const update of [null, 'string', 42, [], {}, { update_id: 'abc' }]) {
    const outcome = await handleUpdate(update, harness.deps);
    assert.equal(outcome.kind, 'ignored', JSON.stringify(update));
  }
  const photoOnly = {
    update_id: 40,
    message: {
      message_id: 40,
      from: { id: Number(TEST_OPERATOR) },
      chat: { id: Number(TEST_OPERATOR) },
      photo: [{ file_id: 'x' }],
    },
  };
  const outcome = await handleUpdate(photoOnly, harness.deps);
  assert.deepEqual(outcome, { kind: 'ignored', reason: 'no_text' });
});

test('/help and /start answer locally without touching the task service', async () => {
  const harness = createHarness();
  await handleUpdate(messageUpdate({ updateId: 50, text: '/help' }), harness.deps);
  await handleUpdate(messageUpdate({ updateId: 51, text: '/start' }), harness.deps);
  assert.equal(harness.tasks.reports().length, 0);
  assert.equal(harness.tasks.submissions().length, 0);
  assert.equal(harness.transport.texts().length, 2);
});

test('report commands reach the task service with the right kind', async () => {
  const harness = createHarness();
  const commands = ['status', 'agents', 'tasks', 'cost', 'health', 'backups', 'updates'] as const;
  let updateId = 60;
  for (const command of commands) {
    updateId += 1;
    await handleUpdate(messageUpdate({ updateId, text: `/${command}` }), harness.deps);
  }
  assert.deepEqual(
    harness.tasks.reports().map((report) => report.kind),
    [...commands],
  );
});

test('non-decision control commands reach the task service with ids and reasons', async () => {
  const harness = createHarness();
  await handleUpdate(messageUpdate({ updateId: 72, text: '/cancel task-0003' }), harness.deps);
  await handleUpdate(messageUpdate({ updateId: 73, text: '/emergency-stop' }), harness.deps);
  await handleUpdate(messageUpdate({ updateId: 74, text: '/resume' }), harness.deps);

  assert.deepEqual(
    harness.tasks.controls().map((control) => [control.kind, control.taskId, control.reason]),
    [
      ['cancel', 'task-0003', undefined],
      ['emergency-stop', undefined, undefined],
      ['resume', undefined, undefined],
    ],
  );
});

test('a typed /approve or /reject with no token is refused, never applied', async () => {
  const harness = createHarness();
  const approve = await handleUpdate(
    messageUpdate({ updateId: 70, text: '/approve task-0001' }),
    harness.deps,
  );
  const reject = await handleUpdate(
    messageUpdate({ updateId: 71, text: '/reject task-0002 wrong tone' }),
    harness.deps,
  );

  assert.deepEqual(approve, { kind: 'refused', reason: 'token_mismatch' });
  assert.deepEqual(reject, { kind: 'refused', reason: 'token_mismatch' });
  assert.deepEqual(harness.tasks.controls(), [], 'a token-less decision reached the task service');
  for (const text of harness.transport.texts()) {
    assert.match(text, /button/, 'the refusal does not point the operator at the card button');
  }
});

test('/task <id> is a report, not a control action', async () => {
  const harness = createHarness();
  await handleUpdate(messageUpdate({ updateId: 80, text: '/task task-0001' }), harness.deps);
  assert.deepEqual(
    harness.tasks.reports().map((report) => [report.kind, report.taskId]),
    [['task', 'task-0001']],
  );
  assert.equal(harness.tasks.controls().length, 0);
});

test('a parse error is answered with usage and nothing is queued', async () => {
  const harness = createHarness();
  const outcome = await handleUpdate(messageUpdate({ updateId: 90, text: '/research' }), harness.deps);
  assert.deepEqual(outcome, { kind: 'parse_error', code: 'missing_argument' });
  assert.equal(harness.tasks.submissions().length, 0);
  assert.match(harness.transport.texts()[0] ?? '', /Usage/);
});

test('free text that routes to a worker is submitted as a task', async () => {
  const harness = createHarness();
  const outcome = await handleUpdate(
    messageUpdate({ updateId: 100, text: 'research the roofing market for me' }),
    harness.deps,
  );
  assert.equal(outcome.kind, 'submitted');
  const submission = harness.tasks.submissions()[0];
  assert.ok(submission !== undefined);
  assert.equal(submission.decision.intent, 'research');
  assert.equal(submission.goal, 'research the roofing market for me');
});

test('unclear free text asks for clarification instead of guessing', async () => {
  const harness = createHarness();
  const outcome = await handleUpdate(messageUpdate({ updateId: 110, text: 'hey there' }), harness.deps);
  assert.deepEqual(outcome, { kind: 'clarify' });
  assert.equal(harness.tasks.submissions().length, 0);
});

test('a refused request is answered and never queued', async () => {
  const harness = createHarness();
  const outcome = await handleUpdate(
    messageUpdate({ updateId: 120, text: 'show me the api keys' }),
    harness.deps,
  );
  assert.equal(outcome.kind, 'refused');
  assert.equal(harness.tasks.submissions().length, 0);
  assert.match(harness.transport.texts()[0] ?? '', /do not disclose/);
});

test('an unauthorized callback query is answered opaquely and not verified', async () => {
  const harness = createHarness();
  const token = generateApprovalToken();
  harness.approvals.put(makeApprovalRecord({ token }));
  const outcome = await handleUpdate(
    callbackUpdate({
      updateId: 130,
      queryId: 'cbq-2',
      data: buildCallbackData('approve', token),
      fromId: 424242424,
    }),
    harness.deps,
  );
  assert.deepEqual(outcome, { kind: 'unauthorized', notified: true });
  assert.equal(harness.tasks.controls().length, 0);
  const call = harness.transport.calls()[0];
  assert.ok(call !== undefined);
  assert.equal(call.method, 'answerCallbackQuery');
  assert.equal((call.payload as { readonly text?: string }).text, UNAUTHORIZED_MESSAGE);
});

test('a duplicate callback query id is ignored', async () => {
  const token = generateApprovalToken();
  const record = makeApprovalRecord({ token });
  const harness = createHarness({ currentPayloadHash: () => record.payload_hash });
  harness.approvals.put(record);
  const update = callbackUpdate({
    updateId: 140,
    queryId: 'cbq-3',
    data: buildCallbackData('approve', token),
  });
  await handleUpdate(update, harness.deps);
  const second = await handleUpdate(update, harness.deps);
  assert.deepEqual(second, { kind: 'ignored', reason: 'duplicate' });
  assert.equal(harness.tasks.controls().length, 1);
});

test('a rejected callback tells the operator why in safe language', async () => {
  const harness = createHarness();
  const outcome = await handleUpdate(
    callbackUpdate({
      updateId: 150,
      queryId: 'cbq-4',
      data: buildCallbackData('approve', generateApprovalToken()),
    }),
    harness.deps,
  );
  assert.deepEqual(outcome, { kind: 'refused', reason: 'not_found' });
  const call = harness.transport.calls()[0];
  assert.ok(call !== undefined);
  const text = (call.payload as { readonly text?: string }).text ?? '';
  assert.match(text, /no longer available/);
  assert.ok(!text.includes('token'), 'the failure reason leaked internals');
});

test('a failing transport is logged, not thrown', async () => {
  const harness = createHarness({ transportFails: true });
  const outcome = await handleUpdate(messageUpdate({ updateId: 160, text: '/status' }), harness.deps);
  assert.equal(outcome.kind, 'reported');
  assert.ok(eventNames(harness).includes('send_message_failed'));
});
