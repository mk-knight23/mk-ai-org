/**
 * Proves the vacuous-assert detector can actually fire. Same house rule as every other scanner
 * here: a detector nobody has watched fail is not evidence.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { scanText } from '../../scripts/scan-vacuous-asserts.ts';

test('flags assert.throws wrapping a call that is awaited elsewhere in the file', () => {
  const src = [
    "await client.run('INSERT INTO t VALUES (1)');",
    'assert.throws(() => {',
    "  client.run('INSERT ... violates a constraint');",
    '});',
  ].join('\n');

  const findings = scanText(src, 'x.test.ts');

  assert.equal(findings.length, 1);
  assert.equal(findings[0].assertion, 'throws');
  assert.equal(findings[0].asyncCall, 'run');
  assert.equal(findings[0].line, 2);
});

test('flags the doesNotThrow variant, which is the more misleading of the two', () => {
  const src = ['await svc.recordCost(id, row);', 'assert.doesNotThrow(() => svc.recordCost(id, row));'].join('\n');

  const findings = scanText(src, 'y.test.ts');

  assert.equal(findings.length, 1);
  assert.equal(findings[0].assertion, 'doesNotThrow');
});

test('does not flag a genuinely synchronous assertion', () => {
  const src = [
    'await client.run("x");',
    'assert.throws(() => parseTaskId("not-a-uuid"));',
  ].join('\n');

  assert.deepEqual(scanText(src, 'z.test.ts'), []);
});

test('does not flag a file with no awaits at all', () => {
  const src = 'assert.throws(() => { run(); });';

  assert.deepEqual(scanText(src, 'sync-only.test.ts'), []);
});

test('ignores the pattern when it appears in a comment', () => {
  const src = [
    'await client.run("x");',
    '// assert.throws(() => { client.run("y") });',
    ' * assert.throws(() => { client.run("z") });',
  ].join('\n');

  assert.deepEqual(scanText(src, 'commented.test.ts'), []);
});

test('finds the call across a multi-line callback body', () => {
  const src = [
    'await store.insert(row);',
    'assert.throws(',
    '  () => {',
    '    store.insert({',
    '      id: 1,',
    '    });',
    '  },',
    '  /constraint/,',
    ');',
  ].join('\n');

  const findings = scanText(src, 'multiline.test.ts');

  assert.equal(findings.length, 1);
  assert.equal(findings[0].asyncCall, 'insert');
});

test('the correct async form is not flagged', () => {
  const src = [
    'await client.run("x");',
    'await assert.rejects(client.run("y"));',
    'await assert.doesNotReject(client.run("z"));',
  ].join('\n');

  assert.deepEqual(scanText(src, 'correct.test.ts'), []);
});
