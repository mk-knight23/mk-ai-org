/**
 * Static hygiene of this package's own source. These tests read the files on
 * disk, so a future edit that reintroduces a filesystem call, a process spawn, a
 * console write, a direct env read, a third-party import, or an over-long file
 * fails immediately.
 * Owner: Team E (E6).
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const PACKAGE_DIR = dirname(fileURLToPath(import.meta.url));

interface SourceFile {
  readonly name: string;
  readonly text: string;
}

function allSources(): readonly SourceFile[] {
  return readdirSync(PACKAGE_DIR)
    .filter((name) => name.endsWith('.ts'))
    .map((name) => ({ name, text: readFileSync(join(PACKAGE_DIR, name), 'utf8') }));
}

/** Production source files: everything except tests and the test doubles. */
function productionSources(): readonly SourceFile[] {
  return allSources().filter(
    (source) => !source.name.endsWith('.test.ts') && source.name !== 'test-doubles.ts',
  );
}

test('the package has production sources to inspect (these tests are not vacuous)', () => {
  assert.ok(productionSources().length >= 8, 'expected the full module set');
  assert.ok(allSources().length > productionSources().length, 'expected test files too');
});

/**
 * Written as regexes rather than plain substrings so this file does not itself
 * contain a literal import sequence for a bare package name — which the
 * dependency test below would otherwise read as a real third-party import.
 */
const FILESYSTEM_PATTERNS: readonly RegExp[] = [
  /node:fs/,
  /from\s+'fs'/,
  /node:path/,
  /readFileSync/,
  /writeFileSync/,
  /createReadStream/,
  /createWriteStream/,
];

const EXECUTION_PATTERNS: readonly RegExp[] = [
  /child_process/,
  /execSync/,
  /execFile/,
  /spawnSync/,
  /\bspawn\(/,
  /\beval\(/,
  /new\s+Function/,
];

test('no production module in this package can touch the filesystem', () => {
  for (const source of productionSources()) {
    for (const forbidden of FILESYSTEM_PATTERNS) {
      assert.ok(
        !forbidden.test(source.text),
        `${source.name} matches ${String(forbidden)}: a path could become a real file operation`,
      );
    }
  }
});

test('no production module in this package can execute a process', () => {
  for (const source of productionSources()) {
    for (const forbidden of EXECUTION_PATTERNS) {
      assert.ok(
        !forbidden.test(source.text),
        `${source.name} matches ${String(forbidden)}: a goal could reach a shell`,
      );
    }
  }
});

test('no production module logs to the console', () => {
  for (const source of productionSources()) {
    assert.ok(
      !/\bconsole\.(log|info|warn|error|debug)\(/.test(source.text),
      `${source.name} writes to the console instead of the injected logger`,
    );
  }
});

test('no production module reads a credential out of the environment directly', () => {
  for (const source of productionSources()) {
    assert.ok(
      !/process\.env\.[A-Z_]/.test(source.text),
      `${source.name} reads process.env directly; configuration must be injected`,
    );
  }
});

test('every file in this package is under the 400-line limit', () => {
  for (const source of allSources()) {
    const lines = source.text.split('\n').length;
    assert.ok(lines < 400, `${source.name} is ${lines} lines`);
  }
});

/**
 * Matches real `import ... from '<spec>'` / `export ... from '<spec>'` statements
 * only: anchored to the start of a line and requiring the keyword. Prose and
 * string literals that merely mention a package cannot trip it, and — equally
 * important — cannot hide a genuine dependency from it.
 *
 * Known limitation: dynamic module expressions and CommonJS requires are not
 * covered here, so a separate assertion below forbids both outright.
 */
const IMPORT_STATEMENT = /^\s*(?:import|export)\b[^;]*?from\s+'([^']+)'/gm;

export function extractImportSpecifiers(text: string): readonly string[] {
  const found: string[] = [];
  for (const match of text.matchAll(IMPORT_STATEMENT)) {
    const specifier = match[1];
    if (specifier !== undefined) found.push(specifier);
  }
  return found;
}

test('the dependency check is not vacuous: it flags real imports and ignores prose', () => {
  assert.deepEqual(extractImportSpecifiers("import { z } from 'zod';"), ['zod']);
  assert.deepEqual(extractImportSpecifiers("export { a } from 'lodash';"), ['lodash']);
  assert.deepEqual(extractImportSpecifiers("import express from 'express';"), ['express']);
  assert.deepEqual(
    extractImportSpecifiers("import {\n  useState,\n} from 'react';"),
    ['react'],
    'a multi-line import statement must still be seen',
  );
  assert.deepEqual(
    extractImportSpecifiers("// this module used to import from 'zod' but no longer does"),
    [],
    'a comment mentioning a package must not be flagged',
  );
  assert.deepEqual(
    extractImportSpecifiers(`const doc = "imported from 'zod'";`),
    [],
    'a string literal mentioning a package must not be flagged',
  );
  assert.deepEqual(
    extractImportSpecifiers("import test from 'node:test';\nimport { x } from './y.ts';"),
    ['node:test', './y.ts'],
    'the allowed forms are still extracted',
  );
});

// Phrased without the literal call syntax so these assertions do not match their
// own source text or their own failure messages.
test('no file uses a CommonJS require or a dynamic module expression', () => {
  for (const source of allSources()) {
    assert.ok(
      !/\brequire\s*\(/.test(source.text),
      `${source.name} uses a CommonJS require, which the static check cannot resolve`,
    );
    assert.ok(
      !/[^.\w]import\s*\(/.test(source.text),
      `${source.name} uses a dynamic module expression, which the static check cannot see`,
    );
  }
});

test('the package declares no npm dependency', () => {
  let inspected = 0;
  for (const source of allSources()) {
    for (const target of extractImportSpecifiers(source.text)) {
      inspected += 1;
      const isNodeBuiltin = target.startsWith('node:');
      const isRelative = target.startsWith('./') || target.startsWith('../');
      assert.ok(
        isNodeBuiltin || isRelative,
        `${source.name} imports a third-party package: ${target}`,
      );
      if (isRelative) {
        assert.ok(target.endsWith('.ts'), `${source.name} import lacks the .ts suffix: ${target}`);
      }
    }
  }
  assert.ok(inspected >= 50, `only ${inspected} imports were inspected; the scan looks broken`);
});
