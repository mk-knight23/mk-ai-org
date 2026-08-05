import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { APPROVAL_TTL_SECONDS, TOKEN_BYTES } from '../contracts/approval.ts';
import { APPROVAL_TOKEN_CHARS, isWellFormedApprovalToken } from '../core/approval-service.ts';
import {
  TELEGRAM_CALLBACK_DATA_MAX_BYTES,
  TOKEN_TEXT_LENGTH,
  buildCallbackData,
  canonicalJson,
  expiryFromNow,
  formatIst,
  generateApprovalToken,
  hashToken,
  parseCallbackData,
  payloadHash,
  redactPayloadForDisplay,
  renderApprovalCard,
  sha256Hex,
} from './approval-card.ts';
import type { ApprovalCardInput } from './approval-card.ts';

/** Reverses escapeMarkdownV2 so assertions can read the human text. */
function unescape(text: string): string {
  return text.replace(/\\(.)/g, '$1');
}

function tokens(): { approve: string; reject: string; cancel: string } {
  return {
    approve: generateApprovalToken(),
    reject: generateApprovalToken(),
    cancel: generateApprovalToken(),
  };
}

function cardInput(overrides: Partial<ApprovalCardInput> = {}): ApprovalCardInput {
  return {
    task_id: 'task-0042',
    action: 'production_deploy',
    description: 'Deploy commit 9f1c2d to production and restart the web service',
    payload: { commit: '9f1c2d', target: 'production', restart: true },
    risk: 'critical',
    expires_at: '2026-08-04T12:00:00.000Z',
    requested_by: 'worker:opencode',
    tokens: tokens(),
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Canonical JSON + hashing
// ---------------------------------------------------------------------------

test('canonicalJson is key-order independent', () => {
  assert.equal(canonicalJson({ b: 1, a: 2 }), '{"a":2,"b":1}');
  assert.equal(canonicalJson({ a: 2, b: 1 }), canonicalJson({ b: 1, a: 2 }));
});

test('canonicalJson sorts nested keys and preserves array order', () => {
  assert.equal(
    canonicalJson({ z: { y: 1, x: [3, 1, 2] }, a: null }),
    '{"a":null,"z":{"x":[3,1,2],"y":1}}',
  );
});

test('canonicalJson drops undefined properties and nulls undefined array slots', () => {
  assert.equal(canonicalJson({ a: 1, b: undefined }), '{"a":1}');
  assert.equal(canonicalJson([1, undefined, 3]), '[1,null,3]');
});

test('canonicalJson serializes dates as ISO strings', () => {
  assert.equal(canonicalJson({ at: new Date(0) }), '{"at":"1970-01-01T00:00:00.000Z"}');
});

test('canonicalJson refuses values it cannot represent deterministically', () => {
  assert.throws(() => canonicalJson({ n: Number.NaN }), TypeError);
  assert.throws(() => canonicalJson({ n: Number.POSITIVE_INFINITY }), TypeError);
  assert.throws(() => canonicalJson({ n: 1n }), TypeError);
  assert.throws(() => canonicalJson(undefined), TypeError);
});

test('sha256Hex matches the known digest of the empty string', () => {
  assert.equal(
    sha256Hex(''),
    'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
  );
});

test('payloadHash is reproducible from the payload and sensitive to any change', () => {
  const payload = { target: 'production', commit: '9f1c2d' };
  const reordered = { commit: '9f1c2d', target: 'production' };
  assert.equal(payloadHash(payload), payloadHash(reordered));
  assert.notEqual(payloadHash(payload), payloadHash({ ...payload, commit: '9f1c2e' }));
  assert.match(payloadHash(payload), /^[0-9a-f]{64}$/);
});

// ---------------------------------------------------------------------------
// IST rendering
// ---------------------------------------------------------------------------

test('formatIst renders UTC+05:30 without relying on the host timezone', () => {
  assert.equal(formatIst('2026-08-04T12:00:00.000Z'), '2026-08-04 17:30:00 IST (UTC+05:30)');
  assert.equal(formatIst('2026-08-04T19:00:00.000Z'), '2026-08-05 00:30:00 IST (UTC+05:30)');
  assert.throws(() => formatIst('not-a-date'), TypeError);
});

test('expiryFromNow uses the frozen approval TTL', () => {
  const now = new Date('2026-08-04T12:00:00.000Z');
  assert.equal(expiryFromNow(now), '2026-08-04T12:15:00.000Z');
  assert.equal(APPROVAL_TTL_SECONDS, 900);
});

// ---------------------------------------------------------------------------
// Tokens and callback data
// ---------------------------------------------------------------------------

test('a generated token is base64url of the contracted byte length', () => {
  const token = generateApprovalToken();
  assert.equal(token.length, TOKEN_TEXT_LENGTH);
  assert.equal(TOKEN_BYTES, 32);
  assert.match(token, /^[A-Za-z0-9_-]+$/);
  assert.notEqual(token, generateApprovalToken());
});

test('token shape comes from CORE, not from a copy of the rule kept here', () => {
  // D-0008 changed the encoding once. If this layer ever grows its own regex or
  // its own length, the two can drift and one of them will be validating the
  // previous shape while still looking correct.
  assert.equal(TOKEN_TEXT_LENGTH, APPROVAL_TOKEN_CHARS);

  const genuine = generateApprovalToken();
  const candidates = [
    genuine,
    randomBytes(TOKEN_BYTES).toString('hex'), // the pre-D-0008 encoding
    randomBytes(TOKEN_BYTES).toString('base64'), // padded, wrong alphabet
    'A'.repeat(APPROVAL_TOKEN_CHARS - 1),
    `${'A'.repeat(APPROVAL_TOKEN_CHARS - 1)}+`,
    '',
  ];
  for (const candidate of candidates) {
    const coreSaysWellFormed = isWellFormedApprovalToken(candidate);
    let accepted = false;
    try {
      accepted = parseCallbackData(buildCallbackData('approve', candidate)).ok;
    } catch {
      accepted = false; // over the 64-byte limit: still a refusal
    }
    assert.equal(
      accepted,
      coreSaysWellFormed,
      `this layer and core disagree about a token of length ${candidate.length}`,
    );
  }
});

test('callback data round-trips and fits the Telegram 64-byte limit', () => {
  for (const decision of ['approve', 'reject', 'cancel'] as const) {
    const token = generateApprovalToken();
    const data = buildCallbackData(decision, token);
    assert.ok(Buffer.byteLength(data, 'utf8') <= TELEGRAM_CALLBACK_DATA_MAX_BYTES, data);
    const parsed = parseCallbackData(data);
    assert.equal(parsed.ok, true);
    if (parsed.ok) {
      assert.equal(parsed.decision, decision);
      assert.equal(parsed.token, token);
    }
  }
});

test('tampered callback data is rejected', () => {
  const token = generateApprovalToken();
  const good = buildCallbackData('approve', token);
  const bad = [
    '',
    'garbage',
    good.replace('1|', '2|'),
    good.replace('|a|', '|x|'),
    `${good}extra`,
    good.slice(0, -1),
    `1|a|${'!'.repeat(TOKEN_TEXT_LENGTH)}`,
    'x'.repeat(200),
  ];
  for (const candidate of bad) {
    assert.equal(parseCallbackData(candidate).ok, false, `accepted: ${candidate}`);
  }
  assert.equal(parseCallbackData(undefined).ok, false);
  assert.equal(parseCallbackData(42).ok, false);
});

// ---------------------------------------------------------------------------
// Card rendering
// ---------------------------------------------------------------------------

test('the card shows the task, action, exact description, full hash and IST expiry', () => {
  const input = cardInput();
  const card = renderApprovalCard(input);
  const text = unescape(card.text);

  assert.ok(text.includes('APPROVAL REQUIRED'));
  assert.ok(text.includes('task-0042'));
  assert.ok(text.includes('production_deploy'));
  assert.ok(text.includes(input.description));
  assert.ok(text.includes('2026-08-04 17:30:00 IST (UTC+05:30)'));

  const expected = payloadHash(input.payload);
  assert.equal(card.payload_hash, expected);
  assert.ok(text.includes(expected), 'the full hash is not on the card');
  assert.match(expected, /^[0-9a-f]{64}$/);
  assert.ok(!text.includes(`${expected.slice(0, 12)}...`), 'the hash must not be truncated');
  assert.equal(card.parse_mode, 'MarkdownV2');
});

test('the card carries one-time-token buttons for approve, reject and cancel', () => {
  const input = cardInput();
  const card = renderApprovalCard(input);
  const buttons = card.reply_markup.inline_keyboard.flat();
  assert.equal(buttons.length, 3);
  const labels = buttons.map((button) => button.text);
  assert.deepEqual(labels, ['Approve', 'Reject', 'Cancel task']);
  const seen = new Set<string>();
  for (const button of buttons) {
    assert.ok(Buffer.byteLength(button.callback_data, 'utf8') <= 64);
    const parsed = parseCallbackData(button.callback_data);
    assert.equal(parsed.ok, true);
    if (parsed.ok) {
      assert.equal(seen.has(parsed.token), false, 'each button must carry a distinct token');
      seen.add(parsed.token);
    }
  }
});

test('a payload field named like a secret is redacted on the card', () => {
  const secretValue = 'sup3r-s3cret-value-not-for-telegram';
  const input = cardInput({
    payload: {
      target: 'production',
      api_key: secretValue,
      nested: { db_password: secretValue, host: 'db.internal' },
    },
  });
  const card = renderApprovalCard(input);
  const text = unescape(card.text);

  assert.ok(!text.includes(secretValue), 'the card leaked a secret value');
  assert.ok(text.includes('[REDACTED]'));
  assert.ok(text.includes('nested.host: db.internal'), 'non-secret fields still shown');
  assert.ok(
    card.warnings.some((warning) => warning.startsWith('payload_contained_secret_like_field')),
    'the redaction was not reported',
  );
  const warning = card.warnings[0] ?? '';
  assert.ok(warning.includes('api_key'));
  assert.ok(warning.includes('nested.db_password'));
});

test('redaction never weakens the binding: the hash covers the real payload', () => {
  const payload = { target: 'production', api_key: 'real-secret' };
  const input = cardInput({ payload });
  const card = renderApprovalCard(input);
  assert.equal(card.payload_hash, payloadHash(payload));
  assert.notEqual(
    card.payload_hash,
    payloadHash({ target: 'production', api_key: '[REDACTED]' }),
    'the hash must bind the real payload, not the display copy',
  );
});

test('an empty payload renders without crashing', () => {
  const card = renderApprovalCard(cardInput({ payload: {} }));
  assert.ok(unescape(card.text).includes('Payload: (empty)'));
});

test('a long payload is truncated and reported', () => {
  const payload: Record<string, unknown> = {};
  for (let index = 0; index < 40; index += 1) payload[`field_${index}`] = 'x'.repeat(400);
  const card = renderApprovalCard(cardInput({ payload }));
  assert.ok(card.warnings.includes('payload_preview_truncated'));
});

test('redactPayloadForDisplay strips control characters from values', () => {
  const result = redactPayloadForDisplay({ note: 'a‮b' });
  assert.deepEqual(result.display, [{ key: 'note', value: 'ab' }]);
});
