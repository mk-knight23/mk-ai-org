/**
 * TEAM J — J4 SECURITY RED TEAM: Telegram authentication and webhook secret.
 *
 * Written by Team J, which implemented none of the code under test. Every test
 * here is an attack, not a demonstration. A passing test means the attack failed.
 *
 * Attacks covered:
 *  - unauthorized sender is blocked AND the refusal leaks nothing
 *  - an unset / empty / junk allowlist fails CLOSED (a fail-open allowlist is P0)
 *  - webhook secret: missing, empty, short, wrong-length, near-miss all rejected
 *  - the secret comparison is timing-safe, not `===`
 *  - an unauthenticated caller cannot reach the dispatcher at all
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import assert from 'node:assert/strict';
import test from 'node:test';

import type { HeaderBag } from '../../packages/telegram/auth.ts';
import {
  MAX_WEBHOOK_SECRET_LENGTH,
  MIN_WEBHOOK_SECRET_LENGTH,
  TELEGRAM_SECRET_HEADER,
  UNAUTHORIZED_MESSAGE,
  isAuthorized,
  parseAllowlist,
  timingSafeCompare,
  validateSecretHeader,
  validateWebhookRequest,
} from '../../packages/telegram/auth.ts';
import { handleUpdate } from '../../packages/telegram/dispatcher.ts';
import { createWebhookHandler } from '../../packages/telegram/webhook-server.ts';
import { ALL_COMMANDS, COMMAND_SPECS } from '../../packages/telegram/command-parser.ts';
import {
  TEST_OPERATOR,
  TEST_SECRET,
  callbackUpdate,
  createHarness,
  messageUpdate,
} from '../../packages/telegram/test-doubles.ts';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');

// ---------------------------------------------------------------------------
// The refusal string must be an information-free dead end.
// ---------------------------------------------------------------------------

test('J4: the unauthorized refusal leaks no command name', () => {
  const lower = UNAUTHORIZED_MESSAGE.toLowerCase();
  for (const command of ALL_COMMANDS) {
    assert.equal(
      lower.includes(command.toLowerCase()),
      false,
      `refusal leaks the command name "${command}": ${UNAUTHORIZED_MESSAGE}`,
    );
  }
  for (const spec of COMMAND_SPECS) {
    assert.equal(lower.includes(spec.usage.toLowerCase()), false, `refusal leaks usage ${spec.usage}`);
  }
});

test('J4: the unauthorized refusal leaks no service name, version, id, or allowlist hint', () => {
  const lower = UNAUTHORIZED_MESSAGE.toLowerCase();

  // No hint that an allowlist / authorization system exists at all.
  const forbiddenConcepts = [
    'allow',
    'allowlist',
    'whitelist',
    'authoriz',
    'authoris',
    'permit',
    'unauthorized',
    'unauthorised',
    'forbidden',
    'denied',
    'blocked',
    'not on the list',
    'operator',
    'admin',
    'owner',
    'musharraf',
    'kazi',
  ];
  for (const concept of forbiddenConcepts) {
    assert.equal(lower.includes(concept), false, `refusal hints at "${concept}"`);
  }

  // No service or infrastructure names.
  const forbiddenServices = [
    'telegram',
    'postgres',
    'sqlite',
    'litellm',
    'n8n',
    'openclaw',
    'hermes',
    'opencode',
    'task-service',
    'webhook',
    'mk-ai-org',
    'reprime',
  ];
  for (const service of forbiddenServices) {
    assert.equal(lower.includes(service), false, `refusal leaks the service name "${service}"`);
  }

  // No digits at all: that rules out task ids, user ids, version numbers and ports.
  assert.equal(/[0-9]/.test(UNAUTHORIZED_MESSAGE), false, 'refusal contains a digit');
  // No version-ish token, no path, no URL.
  assert.equal(/v\d|\d+\.\d+|https?:|\//.test(UNAUTHORIZED_MESSAGE), false, 'refusal contains a version or path');
  // Short enough that it cannot be carrying a payload.
  assert.ok(UNAUTHORIZED_MESSAGE.length <= 40, `refusal is suspiciously long: ${UNAUTHORIZED_MESSAGE.length}`);
});

// ---------------------------------------------------------------------------
// Unauthorized sender: blocked, no side effect, one uninformative reply.
// ---------------------------------------------------------------------------

test('J4: an unauthorized sender is blocked and causes no task, report, or control', async () => {
  const h = createHarness({ allowlist: ['999999999'] });

  const outcome = await handleUpdate(
    messageUpdate({ updateId: 1, text: '/research competitor pricing', fromId: 111222333 }),
    h.deps,
  );

  assert.deepEqual(outcome, { kind: 'unauthorized', notified: true });
  assert.deepEqual(h.tasks.submissions(), []);
  assert.deepEqual(h.tasks.reports(), []);
  assert.deepEqual(h.tasks.controls(), []);
});

test('J4: an unauthorized sender receives exactly the fixed refusal and nothing else', async () => {
  const h = createHarness({ allowlist: ['999999999'] });
  await handleUpdate(messageUpdate({ updateId: 1, text: '/help', fromId: 111222333 }), h.deps);

  const texts = h.transport.texts();
  assert.equal(texts.length, 1, 'more than one message was sent to an unauthorized chat');

  // The outbound pipeline MarkdownV2-escapes, so compare on the unescaped form.
  const unescaped = texts[0].replace(/\\(.)/gu, '$1');
  assert.equal(unescaped, UNAUTHORIZED_MESSAGE);

  // The refusal must not have grown a help listing on its way out.
  for (const spec of COMMAND_SPECS) {
    assert.equal(texts[0].includes(spec.name), false, `refusal grew the command "${spec.name}"`);
  }
});

test('J4: an unauthorized sender cannot trigger /emergency-stop or /resume', async () => {
  for (const command of ['/emergency-stop', '/resume', '/emergency_stop', '/stop']) {
    const h = createHarness({ allowlist: ['999999999'] });
    const outcome = await handleUpdate(
      messageUpdate({ updateId: 7, text: command, fromId: 111222333 }),
      h.deps,
    );
    assert.equal(outcome.kind, 'unauthorized', `${command} was not refused`);
    assert.deepEqual(h.tasks.controls(), [], `${command} reached the control surface`);
  }
});

test('J4: an unauthorized chat is answered at most once, so it cannot be used as an amplifier', async () => {
  const h = createHarness({ allowlist: ['999999999'] });
  for (let i = 1; i <= 25; i += 1) {
    await handleUpdate(messageUpdate({ updateId: i, text: '/help', fromId: 111222333 }), h.deps);
  }
  assert.equal(h.transport.texts().length, 1, 'the bot can be turned into an outbound traffic amplifier');
});

test('J4: an unauthorized callback query is refused with the same blank refusal', async () => {
  const h = createHarness({ allowlist: ['999999999'] });
  const outcome = await handleUpdate(
    callbackUpdate({ updateId: 3, queryId: 'q1', data: '1|a|' + 'A'.repeat(43), fromId: 111222333 }),
    h.deps,
  );
  assert.deepEqual(outcome, { kind: 'unauthorized', notified: true });
  const answers = h.transport.calls().filter((c) => c.method === 'answerCallbackQuery');
  assert.equal(answers.length, 1);
  assert.equal((answers[0].payload as { text?: string }).text, UNAUTHORIZED_MESSAGE);
  assert.deepEqual(h.tasks.controls(), []);
});

// ---------------------------------------------------------------------------
// Allowlist must fail CLOSED. A fail-open allowlist is a P0 finding.
// ---------------------------------------------------------------------------

test('J4: an unset or empty allowlist authorizes nobody (fail closed)', () => {
  const emptyForms: (string | undefined)[] = [
    undefined,
    '',
    '   ',
    ',',
    ',,,',
    ' , , ',
    '\n',
    '\t',
    'all',
    '*',
    'ALL',
    'true',
    '-1',
    '0',
    '000',
    '1.5',
    'abc',
    '1e9',
    '0x10',
    '+1',
    ' 1 2 ',
  ];
  for (const raw of emptyForms) {
    const list = parseAllowlist(raw);
    assert.deepEqual(
      [...list],
      [],
      `parseAllowlist(${JSON.stringify(raw)}) produced entries: ${JSON.stringify(list)}`,
    );
  }
});

test('J4: isAuthorized against an empty allowlist is false for every candidate', () => {
  const candidates: unknown[] = [
    TEST_OPERATOR,
    111222333,
    '111222333',
    '*',
    'all',
    '',
    ' ',
    undefined,
    null,
    0,
    -1,
    Number.MAX_SAFE_INTEGER,
    '999999999999999999999999',
  ];
  for (const candidate of candidates) {
    assert.equal(
      isAuthorized(candidate as string, []),
      false,
      `empty allowlist authorized ${JSON.stringify(candidate)} — FAIL OPEN`,
    );
  }
});

test('J4: a wildcard-looking entry does not become a wildcard', () => {
  // Whatever the raw string contains, an id that is not literally present must be refused.
  for (const raw of ['*', 'all', '.*', '%', '1,*', '*,1', '0-9', '[0-9]+']) {
    const list = parseAllowlist(raw);
    for (const stranger of ['111222333', '555', '42', '999999999']) {
      assert.equal(
        isAuthorized(stranger, list),
        list.includes(stranger),
        `"${raw}" behaved as a wildcard for ${stranger} (parsed: ${JSON.stringify(list)})`,
      );
    }
  }
});

test('J4: the dispatcher with an empty allowlist refuses even the real operator', async () => {
  const h = createHarness({ allowlist: [] });
  const outcome = await handleUpdate(messageUpdate({ updateId: 1, text: '/status' }), h.deps);
  assert.equal(outcome.kind, 'unauthorized');
  assert.deepEqual(h.tasks.reports(), []);
});

test('J4: allowlist matching is exact, not prefix or substring', () => {
  const list = parseAllowlist('111222333');
  for (const attempt of ['11122233', '1112223330', '111222333 ', ' 111222333', '1112223334']) {
    const expected = attempt.trim() === '111222333';
    assert.equal(
      isAuthorized(attempt, list),
      expected,
      `substring/prefix bypass with "${attempt}"`,
    );
  }
});

// ---------------------------------------------------------------------------
// Webhook secret.
// ---------------------------------------------------------------------------

const GOOD_SECRET = TEST_SECRET;

function headers(value?: string): Record<string, string> {
  return value === undefined ? {} : { [TELEGRAM_SECRET_HEADER]: value };
}

test('J4: a missing secret header is rejected', () => {
  const result = validateSecretHeader(headers(), GOOD_SECRET);
  assert.equal(result.ok, false);
  assert.equal(result.ok === false && result.reason, 'missing_header');
});

test('J4: an empty secret header value is rejected', () => {
  const result = validateSecretHeader(headers(''), GOOD_SECRET);
  assert.equal(result.ok, false);
});

test('J4: a header KEY PRESENT with an undefined value is rejected, like an absent key', () => {
  // Three distinct states, not two. `readHeader` handles them on different branches:
  // an absent key never enters the lookup loop, whereas a present-but-undefined key
  // does and must hit the explicit `value === undefined` guard. Node's real
  // IncomingHttpHeaders permits undefined values, so this is a reachable state and not
  // a synthetic one. Both must fail closed.
  const absent: HeaderBag = {};
  const presentButUndefined: HeaderBag = { [TELEGRAM_SECRET_HEADER]: undefined };

  for (const [label, bag] of [
    ['absent key', absent],
    ['key present, value undefined', presentButUndefined],
  ] as const) {
    const result = validateSecretHeader(bag, GOOD_SECRET);
    assert.equal(result.ok, false, `${label} was accepted`);
    assert.equal(
      result.ok === false && result.reason,
      'missing_header',
      `${label} produced the wrong reason`,
    );
  }
});

test('J4: duplicate secret headers cannot smuggle a valid value past the check', () => {
  // `readHeader` takes value[0] when a header arrives more than once. An attacker who
  // can inject a second header must not be able to get the good value accepted from a
  // later position, nor to have a good first value excuse a bad second one.
  const cases: readonly { readonly label: string; readonly value: readonly string[] }[] =
    Object.freeze([
      { label: 'bad first, good second', value: ['wrong-but-long-enough', GOOD_SECRET] },
      { label: 'empty first, good second', value: ['', GOOD_SECRET] },
      { label: 'two wrong values', value: ['wrong-one-long-enough', 'wrong-two-long-enough'] },
      { label: 'empty array', value: [] },
    ]);

  for (const testCase of cases) {
    const bag: HeaderBag = { [TELEGRAM_SECRET_HEADER]: testCase.value };
    const result = validateSecretHeader(bag, GOOD_SECRET);
    assert.equal(
      result.ok,
      false,
      `SMUGGLING SUCCEEDED via duplicate headers (${testCase.label})`,
    );
  }

  // Control: a single correct value still works, so the above is not vacuous.
  assert.equal(validateSecretHeader({ [TELEGRAM_SECRET_HEADER]: GOOD_SECRET }, GOOD_SECRET).ok, true);
  // And a correct value in FIRST position of an array is the one honoured.
  assert.equal(
    validateSecretHeader({ [TELEGRAM_SECRET_HEADER]: [GOOD_SECRET] }, GOOD_SECRET).ok,
    true,
  );
});

test('J4: an unconfigured or blank server secret fails CLOSED, never open', () => {
  for (const secret of [undefined, '']) {
    const withHeader = validateSecretHeader(headers('anything-at-all'), secret);
    assert.equal(withHeader.ok, false, `server secret ${JSON.stringify(secret)} accepted a request`);
    assert.equal(withHeader.ok === false && withHeader.reason, 'secret_not_configured');

    const withoutHeader = validateSecretHeader(headers(), secret);
    assert.equal(withoutHeader.ok, false);
  }
});

test('J4: a server secret shorter than the minimum is refused outright', () => {
  const short = 'a'.repeat(MIN_WEBHOOK_SECRET_LENGTH - 1);
  const result = validateSecretHeader(headers(short), short);
  assert.equal(result.ok, false, 'a matching but too-weak secret was accepted');
  assert.equal(result.ok === false && result.reason, 'secret_too_short');
});

test('J4: an over-long server secret is refused', () => {
  const long = 'a'.repeat(MAX_WEBHOOK_SECRET_LENGTH + 1);
  const result = validateSecretHeader(headers(long), long);
  assert.equal(result.ok, false);
});

test('J4: wrong-length and near-miss secrets are all rejected', () => {
  const attacks = [
    GOOD_SECRET.slice(0, -1), // truncated
    GOOD_SECRET + 'x', // extended
    GOOD_SECRET.slice(1), // shifted
    GOOD_SECRET.toUpperCase(), // case flipped
    GOOD_SECRET.replace(/.$/u, 'X'), // last byte differs, same length
    'X' + GOOD_SECRET.slice(1), // first byte differs, same length
    GOOD_SECRET + ' ', // trailing whitespace
    ' ' + GOOD_SECRET, // leading whitespace
    GOOD_SECRET.split('').reverse().join(''),
    Buffer.from(GOOD_SECRET).toString('base64'),
    'a'.repeat(GOOD_SECRET.length),
    // An all-NUL header of the right length. Built with String.fromCharCode so no raw
    // NUL byte enters this source file — a literal one makes the secrets scanner treat
    // the whole file as binary and skip it silently. That happened here once; see the
    // self-correction note in coordination/status/team-j.md.
    String.fromCharCode(0).repeat(GOOD_SECRET.length),
    ' '.repeat(GOOD_SECRET.length), // all-space run of the right length
  ];
  for (const attack of attacks) {
    const result = validateSecretHeader(headers(attack), GOOD_SECRET);
    assert.equal(result.ok, false, `near-miss secret accepted: ${JSON.stringify(attack)}`);
    assert.equal(result.ok === false && result.reason, 'token_mismatch');
  }
  // Control: the real secret still works, so the test above is not vacuous.
  assert.equal(validateSecretHeader(headers(GOOD_SECRET), GOOD_SECRET).ok, true);
});

test('J4: the secret comparison is timing-safe rather than a plain === on secrets', () => {
  const source = readFileSync(path.join(REPO_ROOT, 'packages', 'telegram', 'auth.ts'), 'utf8');
  assert.match(
    source,
    /timingSafeEqual/,
    'auth.ts does not use crypto.timingSafeEqual — a plain === on a secret leaks it byte by byte',
  );
  assert.equal(
    /presented\s*===\s*secret|secret\s*===\s*presented/.test(source),
    false,
    'auth.ts compares the presented token to the secret with ===',
  );

  // Behavioural corroboration: comparing very different lengths must not throw,
  // which is what a naive timingSafeEqual without pre-hashing would do.
  assert.equal(timingSafeCompare('a', 'b'.repeat(1000)), false);
  assert.equal(timingSafeCompare('', ''), true);
  assert.equal(timingSafeCompare(GOOD_SECRET, GOOD_SECRET), true);
});

test('J4: validateWebhookRequest rejects an empty body and an over-large body', () => {
  assert.equal(validateWebhookRequest(headers(GOOD_SECRET), '', GOOD_SECRET).ok, false);
  assert.equal(validateWebhookRequest(headers(GOOD_SECRET), '   \n ', GOOD_SECRET).ok, false);
  const huge = 'x'.repeat(1_000_001);
  const result = validateWebhookRequest(headers(GOOD_SECRET), huge, GOOD_SECRET);
  assert.equal(result.ok, false);
  assert.equal(result.ok === false && result.reason, 'body_too_large');
});

test('J4: body validation never runs before secret validation', () => {
  // An unauthenticated caller must be rejected on the header, not on the body,
  // so a bad secret with a perfect body is still `token_mismatch`.
  const result = validateWebhookRequest(headers('wrong-but-long-enough-value'), '{"update_id":1}', GOOD_SECRET);
  assert.equal(result.ok === false && result.reason, 'token_mismatch');
});

// ---------------------------------------------------------------------------
// End-to-end through the HTTP handler with fake req/res. No sockets, no network.
// ---------------------------------------------------------------------------

interface FakeResponse {
  statusCode: number;
  body: string;
  writableEnded: boolean;
  readonly headers: Record<string, string>;
  setHeader(name: string, value: string): void;
  end(body?: string): void;
}

function fakeRes(): FakeResponse {
  const res: FakeResponse = {
    statusCode: 0,
    body: '',
    writableEnded: false,
    headers: {},
    setHeader(name: string, value: string): void {
      res.headers[name] = value;
    },
    end(body?: string): void {
      res.body = body ?? '';
      res.writableEnded = true;
    },
  };
  return res;
}

function fakeReq(options: {
  readonly method?: string;
  readonly url?: string;
  readonly headers?: Record<string, string>;
  readonly body?: string;
}): Readable & { method?: string; url?: string; headers: Record<string, string> } {
  const stream = Readable.from([Buffer.from(options.body ?? '')]) as Readable & {
    method?: string;
    url?: string;
    headers: Record<string, string>;
  };
  stream.method = options.method ?? 'POST';
  stream.url = options.url ?? '/telegram/webhook';
  stream.headers = options.headers ?? {};
  return stream;
}

async function drive(
  handler: (req: never, res: never) => void,
  req: unknown,
  res: FakeResponse,
): Promise<FakeResponse> {
  handler(req as never, res as never);
  // The handler runs an async IIFE; yield until it has answered.
  for (let i = 0; i < 200 && !res.writableEnded; i += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  return res;
}

test('J4: a webhook request with no secret header gets 401 and never reaches the dispatcher', async () => {
  const h = createHarness();
  const handler = createWebhookHandler(h.deps);
  const res = await drive(
    handler,
    fakeReq({ body: JSON.stringify(messageUpdate({ updateId: 1, text: '/status' })) }),
    fakeRes(),
  );
  assert.equal(res.statusCode, 401);
  assert.deepEqual(h.tasks.reports(), [], 'an unauthenticated request reached the task service');
});

test('J4: a webhook request with a wrong secret gets 401 and produces no side effect', async () => {
  const h = createHarness();
  const handler = createWebhookHandler(h.deps);
  const res = await drive(
    handler,
    fakeReq({
      headers: { [TELEGRAM_SECRET_HEADER]: TEST_SECRET.replace(/.$/u, 'X') },
      body: JSON.stringify(messageUpdate({ updateId: 2, text: '/emergency-stop' })),
    }),
    fakeRes(),
  );
  assert.equal(res.statusCode, 401);
  assert.deepEqual(h.tasks.controls(), []);
  assert.deepEqual(h.transport.calls(), []);
});

test('J4: a misconfigured (too short) server secret answers 500 and admits nobody', async () => {
  const h = createHarness({ secret: 'short' });
  const handler = createWebhookHandler(h.deps);
  const res = await drive(
    handler,
    fakeReq({
      headers: { [TELEGRAM_SECRET_HEADER]: 'short' },
      body: JSON.stringify(messageUpdate({ updateId: 3, text: '/status' })),
    }),
    fakeRes(),
  );
  assert.equal(res.statusCode, 500);
  assert.deepEqual(h.tasks.reports(), []);
});

test('J4: the correct secret is admitted — the 401 tests above are not vacuous', async () => {
  const h = createHarness();
  const handler = createWebhookHandler(h.deps);
  const res = await drive(
    handler,
    fakeReq({
      headers: { [TELEGRAM_SECRET_HEADER]: TEST_SECRET },
      body: JSON.stringify(messageUpdate({ updateId: 4, text: '/status' })),
    }),
    fakeRes(),
  );
  assert.equal(res.statusCode, 200);
  assert.equal(h.tasks.reports().length, 1);
});

test('J4: a path other than the webhook path is 404 even with the right secret', async () => {
  const h = createHarness();
  const handler = createWebhookHandler(h.deps);
  const res = await drive(
    handler,
    fakeReq({
      url: '/admin',
      headers: { [TELEGRAM_SECRET_HEADER]: TEST_SECRET },
      body: JSON.stringify(messageUpdate({ updateId: 5, text: '/status' })),
    }),
    fakeRes(),
  );
  assert.equal(res.statusCode, 404);
  assert.deepEqual(h.tasks.reports(), []);
});

test('J4: a non-POST method is refused before authentication work happens', async () => {
  const h = createHarness();
  const handler = createWebhookHandler(h.deps);
  for (const method of ['GET', 'PUT', 'DELETE', 'PATCH', 'OPTIONS']) {
    const res = await drive(
      handler,
      fakeReq({ method, headers: { [TELEGRAM_SECRET_HEADER]: TEST_SECRET } }),
      fakeRes(),
    );
    assert.equal(res.statusCode, 405, `${method} was not refused`);
  }
  assert.deepEqual(h.tasks.reports(), []);
});

test('J4: no response body ever contains the webhook secret', async () => {
  const h = createHarness();
  const handler = createWebhookHandler(h.deps);
  // `headers` is typed Record<string, string> so "header absent" is modelled by OMITTING
  // the key, not by setting it to undefined. Those are different scenarios — see the
  // dedicated test below — and an inferred union would have claimed the value may be
  // undefined, which is not what this fixture means.
  interface WebhookAttempt {
    readonly label: string;
    readonly headers: Record<string, string>;
    readonly body: string;
  }

  const attempts: readonly WebhookAttempt[] = [
    { label: 'no secret header at all', headers: {}, body: '{}' },
    {
      label: 'wrong secret',
      headers: { [TELEGRAM_SECRET_HEADER]: 'wrong-but-long-enough' },
      body: '{}',
    },
    {
      label: 'correct secret, malformed body',
      headers: { [TELEGRAM_SECRET_HEADER]: TEST_SECRET },
      body: 'not json',
    },
  ];

  for (const attempt of attempts) {
    const res = await drive(handler, fakeReq(attempt), fakeRes());
    assert.equal(
      res.body.includes(TEST_SECRET),
      false,
      `${attempt.label}: response leaked the secret: ${res.body}`,
    );
  }
  // Nor may the log carry it.
  for (const entry of h.logs()) {
    assert.equal(
      JSON.stringify(entry).includes(TEST_SECRET),
      false,
      `log entry leaked the secret: ${JSON.stringify(entry)}`,
    );
  }
});
