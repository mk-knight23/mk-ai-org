import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_WEBHOOK_BODY_BYTES,
  MIN_WEBHOOK_SECRET_LENGTH,
  TELEGRAM_SECRET_HEADER,
  UNAUTHORIZED_MESSAGE,
  createRefusalGate,
  createSeenSet,
  isAuthorized,
  parseAllowlist,
  timingSafeCompare,
  validateSecretHeader,
  validateWebhookRequest,
} from './auth.ts';

const GOOD_SECRET = 'a-sufficiently-long-secret';

function headers(token: string | undefined): Record<string, string> {
  return token === undefined ? {} : { [TELEGRAM_SECRET_HEADER]: token };
}

// ---------------------------------------------------------------------------
// Allowlist — must never fail open
// ---------------------------------------------------------------------------

test('an unset allowlist authorizes nobody', () => {
  const allowlist = parseAllowlist(undefined);
  assert.deepEqual(allowlist, []);
  assert.equal(isAuthorized('123456', allowlist), false);
});

test('an empty or blank allowlist authorizes nobody', () => {
  for (const raw of ['', '   ', ',,,', ' , ']) {
    const allowlist = parseAllowlist(raw);
    assert.deepEqual(allowlist, [], `raw=${JSON.stringify(raw)}`);
    assert.equal(isAuthorized('123456', allowlist), false);
  }
});

test('parseAllowlist accepts only bare positive integers', () => {
  assert.deepEqual(parseAllowlist('123,456'), ['123', '456']);
  assert.deepEqual(parseAllowlist(' 123 , 456 '), ['123', '456']);
  assert.deepEqual(parseAllowlist('123,123'), ['123']);
  assert.deepEqual(parseAllowlist('00123'), ['123']);
  assert.deepEqual(parseAllowlist('abc,-5,1.5,0,+7,1e3'), []);
  assert.deepEqual(parseAllowlist('123,abc,456'), ['123', '456']);
});

test('isAuthorized rejects everything that is not an exact allowlisted id', () => {
  const allowlist = parseAllowlist('111222333');
  assert.equal(isAuthorized('111222333', allowlist), true);
  assert.equal(isAuthorized(111222333, allowlist), true);
  assert.equal(isAuthorized('00111222333', allowlist), true);
  assert.equal(isAuthorized('111222334', allowlist), false);
  assert.equal(isAuthorized('111222333 ', allowlist), true, 'surrounding space is trimmed');
  assert.equal(isAuthorized('111222333abc', allowlist), false);
  assert.equal(isAuthorized(undefined, allowlist), false);
  assert.equal(isAuthorized(null, allowlist), false);
  assert.equal(isAuthorized('', allowlist), false);
});

// ---------------------------------------------------------------------------
// Refusal message must leak nothing
// ---------------------------------------------------------------------------

test('the unauthorized refusal leaks no operational information', () => {
  const message = UNAUTHORIZED_MESSAGE;
  assert.ok(message.length <= 40, 'refusal is short');
  assert.ok(!message.includes('/'), 'no command hint');
  for (const forbidden of [
    'command',
    'task',
    'version',
    'allow',
    'allowlist',
    'user',
    'admin',
    'operator',
    'telegram',
    'bot',
    'hermes',
    'opencode',
    'n8n',
    'openclaw',
    'authoriz',
    'permission',
    'help',
  ]) {
    assert.ok(
      !message.toLowerCase().includes(forbidden),
      `refusal leaked the word "${forbidden}"`,
    );
  }
  assert.ok(!/[0-9]/.test(message), 'no ids or numbers');
});

// ---------------------------------------------------------------------------
// Webhook secret validation
// ---------------------------------------------------------------------------

test('a matching secret header is accepted', () => {
  assert.deepEqual(validateSecretHeader(headers(GOOD_SECRET), GOOD_SECRET), { ok: true });
  assert.deepEqual(validateWebhookRequest(headers(GOOD_SECRET), '{"update_id":1}', GOOD_SECRET), {
    ok: true,
  });
});

test('the secret header is matched case-insensitively on the header NAME', () => {
  const mixed = { 'X-Telegram-Bot-Api-Secret-Token': GOOD_SECRET };
  assert.deepEqual(validateSecretHeader(mixed, GOOD_SECRET), { ok: true });
});

test('an array-valued header uses the first value', () => {
  const bag = { [TELEGRAM_SECRET_HEADER]: [GOOD_SECRET, 'other'] };
  assert.deepEqual(validateSecretHeader(bag, GOOD_SECRET), { ok: true });
});

test('a missing secret header is rejected', () => {
  assert.deepEqual(validateSecretHeader(headers(undefined), GOOD_SECRET), {
    ok: false,
    reason: 'missing_header',
  });
});

test('a mismatched or short presented token is rejected', () => {
  assert.deepEqual(validateSecretHeader(headers('wrong'), GOOD_SECRET), {
    ok: false,
    reason: 'token_mismatch',
  });
  assert.deepEqual(validateSecretHeader(headers(''), GOOD_SECRET), {
    ok: false,
    reason: 'token_mismatch',
  });
  assert.deepEqual(validateSecretHeader(headers('x'.repeat(300)), GOOD_SECRET), {
    ok: false,
    reason: 'token_mismatch',
  });
  assert.deepEqual(validateSecretHeader(headers(`${GOOD_SECRET}x`), GOOD_SECRET), {
    ok: false,
    reason: 'token_mismatch',
  });
});

test('an unconfigured or weak configured secret fails closed', () => {
  assert.deepEqual(validateSecretHeader(headers('anything'), undefined), {
    ok: false,
    reason: 'secret_not_configured',
  });
  assert.deepEqual(validateSecretHeader(headers('anything'), ''), {
    ok: false,
    reason: 'secret_not_configured',
  });
  const weak = 'x'.repeat(MIN_WEBHOOK_SECRET_LENGTH - 1);
  assert.deepEqual(validateSecretHeader(headers(weak), weak), {
    ok: false,
    reason: 'secret_too_short',
  });
});

test('body size and emptiness are enforced after authentication', () => {
  assert.deepEqual(validateWebhookRequest(headers(GOOD_SECRET), '   ', GOOD_SECRET), {
    ok: false,
    reason: 'empty_body',
  });
  const huge = 'x'.repeat(MAX_WEBHOOK_BODY_BYTES + 1);
  assert.deepEqual(validateWebhookRequest(headers(GOOD_SECRET), huge, GOOD_SECRET), {
    ok: false,
    reason: 'body_too_large',
  });
});

test('timingSafeCompare handles unequal lengths without throwing', () => {
  assert.equal(timingSafeCompare('abc', 'abc'), true);
  assert.equal(timingSafeCompare('abc', 'abcd'), false);
  assert.equal(timingSafeCompare('', ''), true);
  assert.equal(timingSafeCompare('a', ''), false);
});

// ---------------------------------------------------------------------------
// Update de-duplication with a hard memory bound
// ---------------------------------------------------------------------------

test('a repeated update_id is a no-op', () => {
  const seen = createSeenSet(10);
  assert.equal(seen.record(5001), true);
  assert.equal(seen.record(5001), false);
  assert.equal(seen.record('5001'), false, 'numeric and string keys normalize together');
  assert.equal(seen.has(5001), true);
  assert.equal(seen.has(5002), false);
});

test('the seen-set is bounded and evicts oldest first', () => {
  const capacity = 8;
  const seen = createSeenSet(capacity);
  for (let id = 1; id <= 100; id += 1) {
    assert.equal(seen.record(id), true);
    assert.ok(seen.size() <= capacity, `size grew past the bound: ${seen.size()}`);
  }
  assert.equal(seen.size(), capacity);
  assert.equal(seen.has(1), false, 'oldest key should have been evicted');
  assert.equal(seen.has(100), true, 'newest key retained');
  // An evicted id can be recorded again — that is the accepted trade-off of a
  // bounded set, and the bound is what stops unbounded memory growth.
  assert.equal(seen.record(1), true);
});

test('the seen-set rejects an invalid capacity', () => {
  assert.throws(() => createSeenSet(0), RangeError);
  assert.throws(() => createSeenSet(-1), RangeError);
  assert.throws(() => createSeenSet(1.5), RangeError);
});

test('the refusal gate answers a given chat at most once and stays bounded', () => {
  const gate = createRefusalGate(4);
  assert.equal(gate.shouldNotify('900'), true);
  assert.equal(gate.shouldNotify('900'), false);
  for (let id = 0; id < 50; id += 1) {
    gate.shouldNotify(`chat-${id}`);
    assert.ok(gate.size() <= 4);
  }
});
