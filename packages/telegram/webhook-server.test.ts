import test from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import {
  MAX_WEBHOOK_BODY_BYTES,
  TELEGRAM_SECRET_HEADER,
  UNAUTHORIZED_MESSAGE,
} from './auth.ts';
import { escapeMarkdownV2 } from './formatter.ts';
import { DEFAULT_WEBHOOK_PATH, createWebhookServer } from './webhook-server.ts';
import type { WebhookDeps } from './webhook-server.ts';
import { buildCallbackData, generateApprovalToken } from './approval-card.ts';
import {
  TEST_OPERATOR,
  TEST_SECRET,
  callbackUpdate,
  createHarness,
  makeApprovalRecord,
  messageUpdate,
} from './test-doubles.ts';
import type { TestHarness } from './test-doubles.ts';

/**
 * Composed at runtime so the source carries no secret-shaped literal, while the
 * value the server compares against is byte-identical. Do not inline.
 */
const WRONG_SECRET = ['wrong-secret', '-value-here'].join('');

async function withServer(
  deps: WebhookDeps,
  body: (base: string) => Promise<void>,
): Promise<void> {
  const server: Server = createWebhookServer(deps);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address() as { readonly port: number };
  try {
    await body(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  }
}

function post(
  base: string,
  payload: unknown,
  options: { readonly secret?: string | null; readonly path?: string; readonly method?: string; readonly raw?: string } = {},
): Promise<Response> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (options.secret !== null) headers[TELEGRAM_SECRET_HEADER] = options.secret ?? TEST_SECRET;
  return fetch(`${base}${options.path ?? DEFAULT_WEBHOOK_PATH}`, {
    method: options.method ?? 'POST',
    headers,
    body: options.raw ?? JSON.stringify(payload),
  });
}

function eventNames(harness: TestHarness): readonly string[] {
  return harness.logs().map((entry) => entry.event);
}

// ---------------------------------------------------------------------------
// HTTP contract
// ---------------------------------------------------------------------------

test('a valid update is accepted, dispatched, and answered 200', async () => {
  const harness = createHarness();
  await withServer(harness.deps, async (base) => {
    const response = await post(base, messageUpdate({ updateId: 1, text: '/research abi tuition' }));
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true });
  });
  assert.equal(harness.tasks.submissions().length, 1);
  const submission = harness.tasks.submissions()[0];
  assert.ok(submission !== undefined);
  assert.equal(submission.decision.intent, 'research');
  assert.equal(submission.idempotency_key, 'telegram:update:1');
  assert.equal(harness.transport.texts().length, 1);
});

test('a bad secret is rejected with 401 and never dispatched', async () => {
  const harness = createHarness();
  await withServer(harness.deps, async (base) => {
    const response = await post(base, messageUpdate({ updateId: 2, text: '/status' }), {
      secret: WRONG_SECRET,
    });
    assert.equal(response.status, 401);
  });
  assert.equal(harness.tasks.reports().length, 0);
  assert.equal(harness.transport.calls().length, 0);
  assert.ok(eventNames(harness).includes('webhook_unauthenticated'));
});

test('a missing secret header is rejected with 401', async () => {
  const harness = createHarness();
  await withServer(harness.deps, async (base) => {
    const response = await post(base, messageUpdate({ updateId: 3, text: '/status' }), {
      secret: null,
    });
    assert.equal(response.status, 401);
  });
  assert.equal(harness.transport.calls().length, 0);
});

test('a misconfigured server secret fails closed with 500', async () => {
  const harness = createHarness({ secret: 'tooshort' });
  await withServer(harness.deps, async (base) => {
    const response = await post(base, messageUpdate({ updateId: 4, text: '/status' }), {
      secret: 'tooshort',
    });
    assert.equal(response.status, 500);
  });
  assert.ok(eventNames(harness).includes('webhook_misconfigured'));
});

test('the wrong method and the wrong path are refused', async () => {
  const harness = createHarness();
  await withServer(harness.deps, async (base) => {
    const wrongMethod = await fetch(`${base}${DEFAULT_WEBHOOK_PATH}`, { method: 'GET' });
    assert.equal(wrongMethod.status, 405);

    const wrongPath = await post(base, messageUpdate({ updateId: 5, text: '/status' }), {
      path: '/somewhere-else',
    });
    assert.equal(wrongPath.status, 404);
  });
  assert.equal(harness.transport.calls().length, 0);
});

test('an unknown user is refused with the opaque message and nothing else', async () => {
  const harness = createHarness();
  await withServer(harness.deps, async (base) => {
    const response = await post(
      base,
      messageUpdate({ updateId: 6, text: '/status', fromId: 999999999, chatId: 999999999 }),
    );
    assert.equal(response.status, 200, 'Telegram must not be told to retry');
  });
  assert.equal(harness.tasks.reports().length, 0);
  assert.equal(harness.tasks.submissions().length, 0);
  assert.deepEqual(harness.transport.texts(), [escapeMarkdownV2(UNAUTHORIZED_MESSAGE)]);
  assert.ok(eventNames(harness).includes('unauthorized_sender'));
});

test('a duplicate update_id is ignored', async () => {
  const harness = createHarness();
  const update = messageUpdate({ updateId: 7, text: '/research something' });
  await withServer(harness.deps, async (base) => {
    assert.equal((await post(base, update)).status, 200);
    assert.equal((await post(base, update)).status, 200);
  });
  assert.equal(harness.tasks.submissions().length, 1, 'the duplicate was processed twice');
  assert.ok(eventNames(harness).includes('duplicate_update'));
});

test('a handler exception still returns 200 and records an internal error', async () => {
  const harness = createHarness({ taskOptions: { throwOnSubmit: true } });
  await withServer(harness.deps, async (base) => {
    const response = await post(base, messageUpdate({ updateId: 8, text: '/research boom' }));
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true });
  });
  const events = eventNames(harness);
  assert.ok(events.includes('dispatch_failed'), `events: ${events.join(',')}`);
  assert.equal(harness.tasks.submissions().length, 0);
});

test('malformed JSON returns 200 and is recorded, not retried', async () => {
  const harness = createHarness();
  await withServer(harness.deps, async (base) => {
    const response = await post(base, null, { raw: '{not json' });
    assert.equal(response.status, 200);
  });
  assert.ok(eventNames(harness).includes('webhook_bad_json'));
});

test('an empty body is answered 200 and recorded', async () => {
  const harness = createHarness();
  await withServer(harness.deps, async (base) => {
    const response = await post(base, null, { raw: '' });
    assert.equal(response.status, 200);
  });
  assert.ok(eventNames(harness).includes('webhook_rejected'));
});

test('an oversized body is rejected with 413', async () => {
  const harness = createHarness();
  await withServer(harness.deps, async (base) => {
    const response = await post(base, null, { raw: 'x'.repeat(MAX_WEBHOOK_BODY_BYTES + 10) });
    assert.equal(response.status, 413);
  });
  assert.ok(eventNames(harness).includes('webhook_body_too_large'));
});

test('a slow dispatch cannot hold the response open', async () => {
  const harness = createHarness({
    taskOptions: { hangOnSubmit: true },
    dispatchTimeoutMs: 25,
  });
  await withServer(harness.deps, async (base) => {
    const started = Date.now();
    const response = await post(base, messageUpdate({ updateId: 9, text: '/research slow' }));
    assert.equal(response.status, 200);
    assert.ok(Date.now() - started < 3_000, 'the response waited on the dispatch');
  });
  assert.ok(eventNames(harness).includes('dispatch_slow'));
});

test('an inline-keyboard approval flows through the HTTP path', async () => {
  const token = generateApprovalToken();
  const record = makeApprovalRecord({ token, task_id: 'task-0099' });
  // The executor still holds exactly the payload the operator approved.
  const harness = createHarness({ currentPayloadHash: () => record.payload_hash });
  harness.approvals.put(record);

  await withServer(harness.deps, async (base) => {
    const response = await post(
      base,
      callbackUpdate({
        updateId: 10,
        queryId: 'cbq-1',
        data: buildCallbackData('approve', token),
      }),
    );
    assert.equal(response.status, 200);
  });

  const controls = harness.tasks.controls();
  assert.equal(controls.length, 1);
  const control = controls[0];
  assert.ok(control !== undefined);
  assert.equal(control.kind, 'approve');
  assert.equal(control.taskId, 'task-0099');
  assert.equal(control.viaCallback, true);
  assert.equal(control.operator, TEST_OPERATOR);
});
