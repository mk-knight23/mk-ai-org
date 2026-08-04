/**
 * Proves the secrets scanner can actually fail. A scanner that never fires is worthless.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { scanDir } from '../../scripts/scan-secrets.ts';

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

test('detects a telegram-bot-token shaped literal', () => {
  const dir = fixture({ 'bad.ts': 'const t = "123456789:AAFakeTokenValueForTestingPurposesOnly123";\n' });

  const findings = scanDir(dir);

  assert.equal(findings.length, 1);
  assert.equal(findings[0].rule, 'telegram_bot_token');
  assert.equal(findings[0].line, 1);
});

test('detects a private key block', () => {
  const dir = fixture({ 'id.pem': '-----BEGIN OPENSSH PRIVATE KEY-----\nnotarealkey\n' });

  assert.equal(scanDir(dir)[0].rule, 'private_key_block');
});

test('detects an assigned literal secret but ignores env references and placeholders', () => {
  const bad = fixture({ 'c.json': '{"password": "hunter2ThisIsLongEnoughToTrip"}' });
  const good = fixture({
    'c.json': '{"password": "${DB_PASSWORD}"}',
    'd.yaml': 'password: os.environ/EMAIL_SMTP_PASSWORD',
    'e.env': 'EMAIL_SMTP_PASSWORD=your-password-here',
  });

  assert.equal(scanDir(bad)[0].rule, 'assigned_literal_secret');
  assert.deepEqual(scanDir(good), []);
});

test('a finding never contains the secret value itself', () => {
  const secret = '123456789:AAFakeTokenValueForTestingPurposesOnly123';
  const dir = fixture({ 'bad.ts': `const t = "${secret}";\n` });

  const serialized = JSON.stringify(scanDir(dir));

  assert.equal(serialized.includes(secret), false);
  assert.match(serialized, /len=\d+/);
});
