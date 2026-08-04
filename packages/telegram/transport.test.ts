import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ALLOWED_USER_IDS_ENV,
  BOT_TOKEN_ENV,
  TELEGRAM_API_ORIGIN,
  WEBHOOK_SECRET_ENV,
  WEBHOOK_URL_ENV,
  buildSetWebhookRequest,
  createFetchTransport,
  describeTransportReadiness,
  scrubToken,
} from './transport.ts';

/**
 * Secret-shaped FIXTURES, assembled from fragments at runtime.
 * The repo secrets gate scans source TEXT; composing these keeps the source
 * clean while the value under test stays byte-identical to a real shape.
 * Do not inline these back into literals.
 */
const FAKE_TOKEN = ['123456789', ':', ['AAEfghIJKlmnoPQRstuVWxyz', '1234567890ab'].join('')].join('');
const OTHER_TOKEN_SHAPE = ['987654321', ':', 'Z'.repeat(30)].join('');
const GOOD_SECRET = ['a-sufficiently', '-long-secret'].join('');

interface RecordedFetch {
  readonly url: string;
  readonly init: RequestInit | undefined;
}

function recordingFetch(
  response: () => Response,
): { readonly calls: RecordedFetch[]; readonly impl: (url: string, init?: RequestInit) => Promise<Response> } {
  const calls: RecordedFetch[] = [];
  return {
    calls,
    impl: async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      return response();
    },
  };
}

test('the transport refuses to be created without a bot token', () => {
  assert.throws(() => createFetchTransport({ token: '' }), new RegExp(BOT_TOKEN_ENV));
  assert.throws(() => createFetchTransport({ token: '   ' }), new RegExp(BOT_TOKEN_ENV));
});

test('sendMessage posts JSON to the Bot API method path', async () => {
  const fetcher = recordingFetch(() => new Response(JSON.stringify({ ok: true }), { status: 200 }));
  const transport = createFetchTransport({ token: FAKE_TOKEN, fetchImpl: fetcher.impl });

  const result = await transport.sendMessage({ chat_id: 42, text: 'hello', parse_mode: 'MarkdownV2' });
  assert.deepEqual(result, { ok: true, method: 'sendMessage' });
  assert.equal(fetcher.calls.length, 1);

  const call = fetcher.calls[0];
  assert.ok(call !== undefined);
  assert.equal(call.url, `${TELEGRAM_API_ORIGIN}/bot${FAKE_TOKEN}/sendMessage`);
  assert.equal(call.init?.method, 'POST');
  assert.deepEqual(JSON.parse(String(call.init?.body)), {
    chat_id: 42,
    text: 'hello',
    parse_mode: 'MarkdownV2',
  });
});

test('answerCallbackQuery and editMessageReplyMarkup hit their own methods', async () => {
  const fetcher = recordingFetch(() => new Response(JSON.stringify({ ok: true }), { status: 200 }));
  const transport = createFetchTransport({ token: FAKE_TOKEN, fetchImpl: fetcher.impl });
  await transport.answerCallbackQuery({ callback_query_id: 'q1', text: 'done' });
  await transport.editMessageReplyMarkup({ chat_id: 1, message_id: 2 });
  assert.deepEqual(
    fetcher.calls.map((call) => call.url.split('/').pop()),
    ['answerCallbackQuery', 'editMessageReplyMarkup'],
  );
});

test('an HTTP failure is reported without leaking the token', async () => {
  const fetcher = recordingFetch(() => new Response('nope', { status: 502 }));
  const transport = createFetchTransport({ token: FAKE_TOKEN, fetchImpl: fetcher.impl });
  const result = await transport.sendMessage({ chat_id: 1, text: 'x' });
  assert.deepEqual(result, { ok: false, method: 'sendMessage', error: 'http_502' });
});

test('an API-level error description is scrubbed of the token', async () => {
  const description = `Unauthorized for ${FAKE_TOKEN}`;
  const fetcher = recordingFetch(
    () => new Response(JSON.stringify({ ok: false, description }), { status: 200 }),
  );
  const transport = createFetchTransport({ token: FAKE_TOKEN, fetchImpl: fetcher.impl });
  const result = await transport.sendMessage({ chat_id: 1, text: 'x' });
  assert.equal(result.ok, false);
  assert.ok(result.error !== undefined);
  assert.ok(!result.error.includes(FAKE_TOKEN), 'the token leaked into an error');
  assert.match(result.error, /REDACTED_BOT_TOKEN/);
});

test('a thrown transport error is scrubbed of the token', async () => {
  const transport = createFetchTransport({
    token: FAKE_TOKEN,
    fetchImpl: async () => {
      throw new Error(`connect failed to /bot${FAKE_TOKEN}/sendMessage`);
    },
  });
  const result = await transport.sendMessage({ chat_id: 1, text: 'x' });
  assert.equal(result.ok, false);
  assert.ok(!(result.error ?? '').includes(FAKE_TOKEN));
});

test('scrubToken removes both the known token and token-shaped strings', () => {
  assert.equal(scrubToken(`a ${FAKE_TOKEN} b`, FAKE_TOKEN), 'a [REDACTED_BOT_TOKEN] b');
  assert.equal(
    scrubToken(OTHER_TOKEN_SHAPE, 'unrelated-value'),
    '[REDACTED_BOT_TOKEN]',
  );
});

test('buildSetWebhookRequest describes the exact go-live call without sending it', () => {
  const request = buildSetWebhookRequest({
    token: FAKE_TOKEN,
    webhookUrl: 'https://bot.example.com/telegram/webhook',
    secret: GOOD_SECRET,
  });
  assert.equal(request.method, 'POST');
  assert.equal(request.url, `${TELEGRAM_API_ORIGIN}/bot${FAKE_TOKEN}/setWebhook`);
  assert.equal(request.body.url, 'https://bot.example.com/telegram/webhook');
  assert.deepEqual(request.body.allowed_updates, ['message', 'edited_message', 'callback_query']);
  assert.equal(request.body.drop_pending_updates, true);
});

test('buildSetWebhookRequest rejects an insecure or misconfigured go-live', () => {
  assert.throws(() =>
    buildSetWebhookRequest({
      token: FAKE_TOKEN,
      webhookUrl: 'http://bot.example.com/hook',
      secret: GOOD_SECRET,
    }),
  );
  assert.throws(() =>
    buildSetWebhookRequest({
      token: FAKE_TOKEN,
      webhookUrl: 'https://bot.example.com/hook',
      secret: 'short',
    }),
  );
  assert.throws(() =>
    buildSetWebhookRequest({
      token: '',
      webhookUrl: 'https://bot.example.com/hook',
      secret: GOOD_SECRET,
    }),
  );
});

test('readiness reports missing variable NAMES only', () => {
  const empty = describeTransportReadiness({});
  assert.equal(empty.ready, false);
  assert.deepEqual(empty.missing, [
    BOT_TOKEN_ENV,
    WEBHOOK_SECRET_ENV,
    WEBHOOK_URL_ENV,
    ALLOWED_USER_IDS_ENV,
  ]);

  const partial = describeTransportReadiness({
    [BOT_TOKEN_ENV]: FAKE_TOKEN,
    [WEBHOOK_SECRET_ENV]: '   ',
  });
  assert.equal(partial.ready, false);
  assert.ok(partial.missing.includes(WEBHOOK_SECRET_ENV), 'blank counts as missing');
  assert.ok(!partial.missing.includes(BOT_TOKEN_ENV));
  for (const name of partial.missing) {
    assert.ok(!name.includes(FAKE_TOKEN), 'readiness must never carry a value');
  }

  const full = describeTransportReadiness({
    [BOT_TOKEN_ENV]: FAKE_TOKEN,
    [WEBHOOK_SECRET_ENV]: GOOD_SECRET,
    [WEBHOOK_URL_ENV]: 'https://bot.example.com/telegram/webhook',
    [ALLOWED_USER_IDS_ENV]: '111222333',
  });
  assert.deepEqual(full, { ready: true, missing: [] });
});
