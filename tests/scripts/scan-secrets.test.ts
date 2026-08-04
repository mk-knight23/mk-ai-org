/**
 * Proves the secrets scanner can actually fail. A scanner that never fires is worthless.
 *
 * Every secret-shaped fixture below is assembled from fragments at runtime, so this file
 * contains no literal secret-shaped string and the scanner does not need an exclusion for its
 * own regression tests. Excluding the tests would make the exclusion list the hole.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { scanDir, takeSkipped, resetSkipped } from '../../scripts/scan-secrets.ts';

const A = 'A'.repeat(34);
const fakeBotToken = ['123456789', ':', 'AAF', A].join('');
const fakeSkKey = ['sk', '-', 'F'.repeat(24)].join('');
const fakeJwt = ['eyJ', 'a'.repeat(12), '.', 'b'.repeat(14), '.', 'c'.repeat(14)].join('');
const fakePrivateKeyHeader = ['-----', 'BEGIN', ' OPENSSH ', 'PRIVATE', ' KEY', '-----'].join('');
const fakeLongLiteral = 'h'.repeat(28);

function fixture(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'mk-secrets-'));
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(abs, content);
  }
  return dir;
}

test('clean directory produces no findings', () => {
  const dir = fixture({
    'app.ts': 'const key = process.env.DEEPSEEK_API_KEY;\nif (!key) throw new Error("missing");\n',
    'config.yaml': 'api_key: os.environ/MOONSHOT_API_KEY\n',
  });

  assert.deepEqual(scanDir(dir), []);
});

test('detects a bot-token shaped literal', () => {
  const dir = fixture({ 'bad.ts': `const t = "${fakeBotToken}";\n` });

  const findings = scanDir(dir);

  assert.equal(findings.length, 1);
  assert.equal(findings[0].rule, 'telegram_bot_token');
  assert.equal(findings[0].line, 1);
});

test('detects a private key block', () => {
  const dir = fixture({ 'id.pem': `${fakePrivateKeyHeader}\nnotarealkey\n` });

  assert.equal(scanDir(dir)[0].rule, 'private_key_block');
});

test('detects an sk-prefixed key and a jwt', () => {
  const skDir = fixture({ 'a.ts': `const k = "${fakeSkKey}";\n` });
  const jwtDir = fixture({ 'b.ts': `const t = "${fakeJwt}";\n` });

  assert.equal(skDir.length > 0, true);
  assert.equal(scanDir(skDir)[0].rule, 'generic_sk_key');
  assert.equal(scanDir(jwtDir)[0].rule, 'jwt');
});

test('detects an assigned literal secret but ignores env references and placeholders', () => {
  const bad = fixture({ 'c.json': `{"password": "${fakeLongLiteral}"}` });
  const good = fixture({
    'c.json': '{"password": "${DB_PASSWORD}"}',
    'd.yaml': 'password: os.environ/EMAIL_SMTP_PASSWORD',
    'e.env': 'EMAIL_SMTP_PASSWORD=your-password-here',
  });

  assert.equal(scanDir(bad)[0].rule, 'assigned_literal_secret');
  assert.deepEqual(scanDir(good), []);
});

test('a finding never contains the secret value itself', () => {
  const dir = fixture({ 'bad.ts': `const t = "${fakeBotToken}";\n` });

  const serialized = JSON.stringify(scanDir(dir));

  assert.equal(serialized.includes(fakeBotToken), false);
  assert.match(serialized, /len=\d+/);
});

test('binary files are skipped rather than scanned', () => {
  const NUL = String.fromCharCode(0);
  const dir = fixture({ 'blob.bin': `${NUL}${NUL}${fakeBotToken}` });

  assert.deepEqual(scanDir(dir), []);
});

test('the scanner skips its own allowlisted files but nothing else', () => {
  const dir = fixture({ '.env.example': `TELEGRAM_BOT_TOKEN=${fakeBotToken}` });

  assert.deepEqual(scanDir(dir), [], '.env.example holds names only and is allowlisted');
});

/**
 * A silent skip is the most dangerous result a scanner can produce: it is indistinguishable from a
 * clean pass. One stray NUL byte removes a file from the security suite and nothing says so. That
 * happened three times during the Phase 1 build — to this scanner's own test file, to a red-team
 * test file, and to the prohibited-provider scanner, which skipped its own source. These tests are
 * the standing proof that a skip is now loud.
 */
test('a NUL-poisoned source file is reported as an unexpected skip, not silently excused', () => {
  const NUL = String.fromCharCode(0);
  const dir = fixture({ 'evil.ts': `const x = 1;${NUL} // hidden from the scanner` });

  resetSkipped();
  const findings = scanDir(dir);
  const skips = takeSkipped();

  assert.deepEqual(findings, [], 'the poisoned file yields no findings — that is the hazard');
  assert.equal(skips.length, 1);
  assert.equal(skips[0].file, 'evil.ts');
  assert.match(skips[0].reason, /NUL byte/);
  assert.equal(skips[0].unexpected, true, 'a .ts file being unscannable is a defect, not an asset');
});

test('a genuine binary asset is skipped without being flagged as a defect', () => {
  const dir = fixture({ 'logo.png': `${String.fromCharCode(0)}PNGDATA` });

  resetSkipped();
  scanDir(dir);
  const skips = takeSkipped();

  assert.equal(skips.every((s) => s.unexpected === false), true, 'binary extensions are expected');
});

test('a fully scannable tree reports zero skips', () => {
  const dir = fixture({ 'a.ts': 'export const ok = true;\n' });

  resetSkipped();
  scanDir(dir);

  assert.deepEqual(takeSkipped(), []);
});
