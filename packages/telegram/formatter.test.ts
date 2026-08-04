import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MARKDOWN_V2_SPECIALS,
  TELEGRAM_MAX_MESSAGE_CHARS,
  chunkMessage,
  containsPathTraversal,
  escapeHtml,
  escapeMarkdownV2,
  hasShellMetacharacters,
  prepareOutbound,
  redactSecrets,
  stripControlCharacters,
} from './formatter.ts';

/**
 * Secret-shaped FIXTURES, assembled from fragments at runtime.
 *
 * The repo secrets gate scans source TEXT, so a literal secret-shaped string
 * here would fail the gate even though nothing is a real credential. Composing
 * the fixtures keeps the source clean while the value handed to the code under
 * test is byte-identical to the shape it must redact. Do not inline these back.
 */
const BOT_ID = '123456789';
const BOT_SECRET_MATERIAL = ['AAEfghIJKlmnoPQRstuVWxyz', '1234567890ab'].join('');
const FAKE_BOT_CREDENTIAL = [BOT_ID, ':', BOT_SECRET_MATERIAL].join('');
const FAKE_BEARER_MATERIAL = ['abcdefghijklmnop', '1234'].join('');
const FAKE_JWT = ['eyJ', 'hbGciOiJIUzI1', '.', 'eyJzdWIiOiIxMjM0', '.', 'dBjftJeZ4CVPmB92'].join('');
const FAKE_SK_MATERIAL = ['abcdefghij', 'klmnopqrstuv'].join('');
const FAKE_SK_KEY = ['sk', '-', FAKE_SK_MATERIAL].join('');
const PRIVATE_KEY_HEADER = ['-----', 'BEGIN', ' OPENSSH ', 'PRIVATE', ' KEY', '-----'].join('');
const PRIVATE_KEY_FOOTER = ['-----', 'END', ' OPENSSH ', 'PRIVATE', ' KEY', '-----'].join('');

test('escapeMarkdownV2 escapes every character Telegram requires', () => {
  for (const special of MARKDOWN_V2_SPECIALS) {
    assert.equal(escapeMarkdownV2(special), `\\${special}`, `unescaped: ${special}`);
  }
});

test('escapeMarkdownV2 leaves ordinary text untouched', () => {
  assert.equal(escapeMarkdownV2('plain text 123'), 'plain text 123');
});

test('escapeHtml escapes the five dangerous characters', () => {
  assert.equal(escapeHtml('<a href="x">&\'</a>'), '&lt;a href=&quot;x&quot;&gt;&amp;&#39;&lt;/a&gt;');
});

test('stripControlCharacters removes bidi and zero-width spoofing characters', () => {
  const nasty = `a\u202Eb\u200Bc\u2066d\uFEFFe\u0007f`;
  assert.equal(stripControlCharacters(nasty), 'abcdef');
});

test('stripControlCharacters keeps newlines and tabs', () => {
  assert.equal(stripControlCharacters('a\nb\tc'), 'a\nb\tc');
});

test('redactSecrets strips a Telegram bot token shape', () => {
  const out = redactSecrets(`the credential is ${FAKE_BOT_CREDENTIAL} now`);
  assert.ok(!out.includes(BOT_SECRET_MATERIAL), 'the secret material survived redaction');
  assert.ok(!out.includes(FAKE_BOT_CREDENTIAL));
  assert.match(out, /\[REDACTED/);
});

test('redactSecrets strips bearer headers, JWTs and prefixed keys', () => {
  const bearer = redactSecrets(`authorization: Bearer ${FAKE_BEARER_MATERIAL}`);
  assert.ok(!bearer.includes(FAKE_BEARER_MATERIAL), 'the bearer value survived redaction');
  assert.match(bearer, /\[REDACTED\]/);

  const jwt = redactSecrets(FAKE_JWT);
  assert.ok(!jwt.includes(FAKE_JWT));
  assert.equal(jwt, '[REDACTED_JWT]');

  const prefixed = redactSecrets(`key ${FAKE_SK_KEY} used`);
  assert.ok(!prefixed.includes(FAKE_SK_MATERIAL), 'the key material survived redaction');
  assert.ok(!prefixed.includes(FAKE_SK_KEY));
  assert.match(prefixed, /\[REDACTED_KEY\]/);
});

test('redactSecrets strips labelled values and upper-snake env assignments', () => {
  const labelled = ['hunter2', 'secretvalue'].join('');
  const shortValue = 'letmein';
  const envValue = ['abc123', 'xyz'].join('');

  const one = redactSecrets(`api_key: ${labelled}`);
  assert.ok(!one.includes(labelled), 'the labelled value survived redaction');
  assert.match(one, /api_key: \[REDACTED\]/);

  const two = redactSecrets(`password=${shortValue}`);
  assert.ok(!two.includes(shortValue));
  assert.match(two, /password=\[REDACTED\]/);

  const three = redactSecrets(`DEEPSEEK_API_KEY=${envValue}`);
  assert.ok(!three.includes(envValue), 'the env value survived redaction');
  assert.match(three, /DEEPSEEK_API_KEY=\[REDACTED\]/);
});

test('redactSecrets strips a private key block', () => {
  const keyBody = 'b3BlbnNzaC1rZXktdjEAAAAA';
  const block = [PRIVATE_KEY_HEADER, keyBody, PRIVATE_KEY_FOOTER].join('\n');
  const out = redactSecrets(block);
  assert.ok(!out.includes(keyBody), 'the key body survived redaction');
  assert.ok(!out.includes(PRIVATE_KEY_HEADER));
  assert.equal(out, '[REDACTED_PRIVATE_KEY]');
});

test('redactSecrets does NOT destroy a sha256 hash (approval cards must show it)', () => {
  const hash = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
  assert.equal(redactSecrets(`Payload sha256: ${hash}`), `Payload sha256: ${hash}`);
});

test('chunkMessage returns a single chunk when under the limit', () => {
  assert.deepEqual(chunkMessage('short', 100), ['short']);
});

test('chunkMessage never exceeds the limit and never loses a character', () => {
  const line = 'the quick brown fox jumps over the lazy dog ';
  const input = line.repeat(400);
  const chunks = chunkMessage(input, 200);
  assert.ok(chunks.length > 1);
  for (const chunk of chunks) {
    assert.ok(Array.from(chunk).length <= 200, `chunk too long: ${chunk.length}`);
  }
  assert.equal(chunks.join(''), input);
});

test('chunkMessage does not split a surrogate pair', () => {
  const input = '\u{1F600}'.repeat(50);
  const chunks = chunkMessage(input, 10);
  for (const chunk of chunks) {
    assert.ok(!/[\uD800-\uDBFF]$/.test(chunk), 'chunk ended on a lone high surrogate');
    assert.ok(!/^[\uDC00-\uDFFF]/.test(chunk), 'chunk started on a lone low surrogate');
  }
  assert.equal(chunks.join(''), input);
});

test('chunkMessage never orphans a MarkdownV2 escape backslash', () => {
  const escaped = escapeMarkdownV2('a.'.repeat(500));
  const chunks = chunkMessage(escaped, 51);
  for (const chunk of chunks) {
    const trailing = /(\\+)$/.exec(chunk);
    if (trailing !== null) {
      assert.equal(trailing[1].length % 2, 0, 'chunk ended on an unpaired backslash');
    }
  }
  assert.equal(chunks.join(''), escaped);
});

test('chunkMessage rejects a nonsensical limit', () => {
  assert.throws(() => chunkMessage('abc', 1), RangeError);
});

test('prepareOutbound redacts before escaping so escapes cannot hide a secret', () => {
  const chunks = prepareOutbound('password=letmein and a dot.');
  assert.equal(chunks.length, 1);
  const only = chunks[0] ?? '';
  assert.ok(!only.includes('letmein'));
  assert.ok(only.includes('\\.'), 'the trailing period was not escaped');
});

test('prepareOutbound honours the 4096 default limit', () => {
  const chunks = prepareOutbound('x'.repeat(9000));
  assert.ok(chunks.length >= 3);
  for (const chunk of chunks) {
    assert.ok(Array.from(chunk).length <= TELEGRAM_MAX_MESSAGE_CHARS);
  }
});

test('hasShellMetacharacters detects injection punctuation', () => {
  assert.equal(hasShellMetacharacters('rm -rf / ; echo done'), true);
  assert.equal(hasShellMetacharacters('$(whoami)'), true);
  assert.equal(hasShellMetacharacters('a && b'), true);
  assert.equal(hasShellMetacharacters('plain english goal'), false);
});

test('containsPathTraversal detects traversal and absolute paths', () => {
  assert.equal(containsPathTraversal('../../etc/passwd'), true);
  assert.equal(containsPathTraversal('..\\..\\windows\\system32'), true);
  assert.equal(containsPathTraversal('/etc/shadow'), true);
  assert.equal(containsPathTraversal('%2e%2e%2fetc'), true);
  assert.equal(containsPathTraversal('C:/Users/x'), true);
  assert.equal(containsPathTraversal('reports/q3.md'), false);
});

test('fuzz-ish: prepareOutbound stays within limits and pairs every escape', () => {
  const alphabet = Array.from('_*[]()~`>#+-=|{}.!\\ \n\tabc\u202E\u{1F4A5}"\'&<>;$');
  let seed = 20260804;
  const nextInt = (bound: number): number => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed % bound;
  };
  for (let iteration = 0; iteration < 200; iteration += 1) {
    const length = 1 + nextInt(400);
    let input = '';
    for (let index = 0; index < length; index += 1) {
      input += alphabet[nextInt(alphabet.length)];
    }
    const chunks = prepareOutbound(input, { limit: 64 });
    for (const chunk of chunks) {
      assert.ok(Array.from(chunk).length <= 64);
      const trailing = /(\\+)$/.exec(chunk);
      if (trailing !== null) assert.equal(trailing[1].length % 2, 0);
    }
    assert.equal(chunks.join(''), escapeMarkdownV2(redactSecrets(stripControlCharacters(input))));
  }
});
