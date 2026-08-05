/**
 * Proves the vacuous-assert detector can actually fire. Same house rule as every other scanner
 * here: a detector nobody has watched fail is not evidence.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { scanText, asyncIdentifiers } from '../../scripts/scan-vacuous-asserts.ts';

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

/**
 * THE BLIND SPOT the red team found in the same-file heuristic, now closed.
 *
 * A file where EVERY call was left synchronous has no surviving `await` to serve as evidence, so
 * the same-file rule reported CLEAN — and that is precisely what a *fully* mis-ported file looks
 * like. Catching partial ports while missing total ones is backwards, because the total case is
 * worse. The scanner now also consults identifiers declared async anywhere in the repository.
 */
test('a totally mis-ported file is caught via a repo-wide async declaration', () => {
  const src = 'assert.doesNotThrow(() => tasks.createTask(input));';

  const withoutEvidence = scanText(src, 'blindspot.test.ts');
  const withEvidence = scanText(src, 'blindspot.test.ts', new Set(['createTask']));

  assert.deepEqual(withoutEvidence, [], 'same-file heuristic alone cannot see this — the blind spot');
  assert.equal(withEvidence.length, 1, 'the repo-wide async set closes it');
  assert.equal(withEvidence[0].asyncCall, 'createTask');
  assert.equal(withEvidence[0].assertion, 'doesNotThrow');
});

test('asyncIdentifiers finds every declaration form it claims to', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mk-async-'));
  writeFileSync(
    join(dir, 'shapes.ts'),
    [
      'export async function alpha(): Promise<void> {}',
      'const obj = { beta: async () => {} };',
      'const gamma = async (x: number) => x;',
      'class C { async delta() {} }',
      'export function epsilon(a: string): Promise<number> { return Promise.resolve(1); }',
      'export function sync(): void {}',
    ].join('\n'),
  );

  const found = asyncIdentifiers(dir);

  for (const name of ['alpha', 'beta', 'gamma', 'delta', 'epsilon']) {
    assert.equal(found.has(name), true, `${name} should be recognised as async`);
  }
  assert.equal(found.has('sync'), false, 'a plainly synchronous function must not be listed');
});

test('a sync-ok marker with a reason suppresses; a bare marker does not', () => {
  const base = ['await client.run("x");', 'assert.throws(() => { client.run("y"); })'];

  const withReason = scanText([base[0], `${base[1]} // sync-ok: SqliteClient.run is synchronous`].join('\n'), 'a.ts');
  const bareMarker = scanText([base[0], `${base[1]} // sync-ok:`].join('\n'), 'b.ts');
  const markerAbove = scanText([base[0], '// sync-ok: the sync client under test', base[1]].join('\n'), 'c.ts');
  const noMarker = scanText(base.join('\n'), 'd.ts');

  assert.deepEqual(withReason, [], 'a reasoned marker suppresses');
  assert.equal(bareMarker.length, 1, 'a marker with no reason must NOT suppress');
  assert.deepEqual(markerAbove, [], 'a marker on the preceding line suppresses');
  assert.equal(noMarker.length, 1, 'no marker, no suppression');
});
