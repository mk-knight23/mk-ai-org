/**
 * Tests for the P0 prohibited-provider scanner.
 *
 * NOTE: this file is listed in SCAN_EXCLUDE_GLOBS precisely because it must contain
 * literal banned strings in order to prove the gate catches them. Do not move these
 * fixtures into a file that the scanner does scan.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findProhibitedMatches } from '../contracts/models.ts';
import {
  exitCodeFor,
  formatScanReport,
  matchesExcludeGlob,
  scanDirectory,
} from '../../scripts/scan-prohibited-providers.ts';

const REPO_ROOT = path.resolve(import.meta.dirname, '../..');

function tempDir(): string {
  return mkdtempSync(path.join(os.tmpdir(), 'mk-scan-'));
}

test('clean fixture directory passes and exits 0', () => {
  const dir = tempDir();
  try {
    writeFileSync(
      path.join(dir, 'gateway.yaml'),
      'model_list:\n  - model_name: mk-fast\n    litellm_params:\n      model: zai/glm-4.7-flashx\n      api_key: os.environ/ZAI_API_KEY\n',
      'utf8',
    );
    writeFileSync(path.join(dir, 'notes.md'), '# Notes\n\nWe route through DeepSeek and Kimi.\n', 'utf8');
    const result = scanDirectory(dir, []);
    assert.deepEqual(result.hits, []);
    assert.equal(result.files_scanned, 2);
    assert.equal(exitCodeFor(result), 0);
    assert.match(formatScanReport(result), /PASS: no prohibited provider references found/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('planted western api base in a nested config is caught and exits 1', () => {
  const dir = tempDir();
  try {
    const nested = path.join(dir, 'infra', 'conf');
    mkdirSync(nested, { recursive: true });
    writeFileSync(
      path.join(nested, 'router.yaml'),
      [
        'model_list:',
        '  - model_name: mk-fast',
        '    litellm_params:',
        '      api_base: https://api.openai.com/v1',
        '',
      ].join('\n'),
      'utf8',
    );
    const result = scanDirectory(dir, []);
    assert.ok(result.hits.length >= 1, 'expected at least one hit');
    const hit = result.hits[0];
    assert.equal(hit.file, 'infra/conf/router.yaml');
    assert.equal(hit.line, 4);
    assert.equal(exitCodeFor(result), 1);

    const report = formatScanReport(result);
    assert.match(report, /^infra\/conf\/router\.yaml:4: /m, 'report must use file:line: match format');
    assert.match(report, /FAIL: \d+ prohibited provider reference\(s\) found/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('catches banned model families across every text file type, not just hostnames', () => {
  const dir = tempDir();
  try {
    writeFileSync(path.join(dir, 'a.ts'), "const model = 'gpt-4o-mini';\n", 'utf8');
    writeFileSync(path.join(dir, 'b.json'), '{ "provider": "anthropic" }\n', 'utf8');
    writeFileSync(path.join(dir, 'c.sh'), '#!/bin/sh\nexport MODEL=gemini\n', 'utf8');
    writeFileSync(path.join(dir, 'd.sql'), '-- vertex_ai lookup\nselect 1;\n', 'utf8');
    writeFileSync(path.join(dir, 'e.md'), 'We also tried claude-3 briefly.\n', 'utf8');
    const result = scanDirectory(dir, []);
    const files = new Set(result.hits.map((h) => h.file));
    for (const expected of ['a.ts', 'b.json', 'c.sh', 'd.sql', 'e.md']) {
      assert.ok(files.has(expected), `expected a hit in ${expected}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('catches leaked western credentials named the way credentials are actually named', () => {
  // The single most important thing this gate has to catch: a real key sitting in an
  // env file or a compose environment block. This is an end-to-end check through
  // scanDirectory, so it also guards the removal of the scanner's old
  // delimiter-flattening second pass — if the frozen patterns ever regress on
  // delimiters, this fails here rather than the gate silently losing coverage.
  // See the HISTORY comment on scanText in the scanner.
  const dir = tempDir();
  try {
    writeFileSync(
      path.join(dir, '.env.example'),
      ['OPENAI_API_KEY=', 'ANTHROPIC_API_KEY=', 'GEMINI_API_KEY=', 'AZURE_OPENAI_KEY=', ''].join('\n'),
      'utf8',
    );
    writeFileSync(
      path.join(dir, 'compose.yaml'),
      'services:\n  app:\n    environment:\n      - OPENAI_BASE_URL=https://example.test\n',
      'utf8',
    );
    const result = scanDirectory(dir, []);
    const lines = new Set(result.hits.map((h) => `${h.file}:${h.line}`));
    for (const expected of [
      '.env.example:1',
      '.env.example:2',
      '.env.example:3',
      '.env.example:4',
      'compose.yaml:4',
    ]) {
      assert.ok(lines.has(expected), `expected a hit at ${expected}`);
    }
    assert.equal(exitCodeFor(result), 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('REGRESSION (underscore boundary): findProhibitedMatches catches <VENDOR>_API_KEY= shapes', () => {
  // This case has its own named test because it was a real defect, not a hypothetical.
  // The patterns were once \b-anchored, and \b never fires between an underscore and a
  // letter, so a leaked western credential written the way credentials are actually
  // written — in a .env file or a compose environment block — was invisible to the
  // policy gate. Agent 02 fixed it on 2026-08-04 by replacing every \b with
  // (?<![a-z0-9]) / (?![a-z0-9]). Keep this test forever: it is cheap, and it is the
  // only thing standing between us and silently reintroducing the flaw.
  assert.deepEqual(findProhibitedMatches('OPENAI_API_KEY=abc'), ['openai']);
  assert.deepEqual(findProhibitedMatches('ANTHROPIC_API_KEY=abc'), ['anthropic']);
  assert.deepEqual(findProhibitedMatches('GEMINI_API_KEY=abc'), ['gemini']);
  assert.deepEqual(findProhibitedMatches('mistral_api_key=x'), ['mistral']);
  assert.deepEqual(findProhibitedMatches('AZURE_OPENAI_ENDPOINT=x'), ['openai', 'azure_openai']);
  // Every delimiter must act as a boundary, not just underscore.
  for (const delimited of ['x-openai-y', 'x.openai.y', 'x/openai/y', 'x openai y']) {
    assert.deepEqual(findProhibitedMatches(delimited), ['openai'], `failed for ${delimited}`);
  }
});

test('REGRESSION (no false positives): approved providers and longer words are not flagged', () => {
  // The other half of the boundary fix. Widening boundaries must not start matching a
  // vendor token buried inside a longer identifier, and must never touch our own
  // approved providers — a gate that cries wolf gets switched off.
  for (const clean of [
    'DEEPSEEK_API_KEY=abc',
    'MOONSHOT_API_KEY=abc',
    'DASHSCOPE_API_KEY=abc',
    'ZAI_API_KEY=abc',
    'MINIMAX_API_KEY=abc',
    'QIANFAN_API_KEY=abc',
    'openaid-tooling',
    'openais',
    'deepseek-v4-flash',
    'glm-4.7',
    'kimi-k2.7-code',
    'MiniMax-M3',
    'qwen3:8b',
  ]) {
    assert.deepEqual(findProhibitedMatches(clean), [], `false positive on ${clean}`);
  }
});

test('hyphenated model families still match — patterns with internal literal delimiters work', () => {
  const dir = tempDir();
  try {
    writeFileSync(path.join(dir, 'x.ts'), "['gpt-5','grok-2','claude-4','o3-mini']\n", 'utf8');
    const result = scanDirectory(dir, []);
    const matches = new Set(result.hits.map((h) => h.match));
    for (const expected of ['gpt-5', 'grok-', 'claude-', 'o3-mini']) {
      assert.ok(matches.has(expected), `expected match ${expected}, got ${[...matches].join(', ')}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an excluded path is not reported and is counted as excluded', () => {
  const dir = tempDir();
  try {
    mkdirSync(path.join(dir, 'vendored'), { recursive: true });
    writeFileSync(path.join(dir, 'vendored', 'thing.ts'), "base='https://api.openai.com'\n", 'utf8');
    writeFileSync(path.join(dir, 'ok.ts'), "const m='deepseek-v4-flash';\n", 'utf8');

    const scanned = scanDirectory(dir, []);
    assert.ok(scanned.hits.length >= 1, 'control: the violation should be found without exclusion');

    const excluded = scanDirectory(dir, ['vendored']);
    assert.deepEqual(excluded.hits, []);
    assert.equal(excluded.files_excluded, 1);
    assert.equal(exitCodeFor(excluded), 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('binary content is skipped out loud, not silently', () => {
  const dir = tempDir();
  try {
    writeFileSync(path.join(dir, 'blob.dat'), Buffer.from([0x41, 0x00, 0x42]));
    writeFileSync(path.join(dir, 'logo.png'), 'not really a png but the extension wins');
    const result = scanDirectory(dir, []);
    const reasons = new Map(result.skipped.map((s) => [s.file, s.reason]));
    assert.match(reasons.get('blob.dat') ?? '', /NUL byte/);
    assert.match(reasons.get('logo.png') ?? '', /binary extension \.png/);
    assert.match(formatScanReport(result), /SKIPPED blob\.dat/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('exclude glob semantics', () => {
  assert.equal(matchesExcludeGlob('node_modules/foo/bar.js', 'node_modules'), true);
  assert.equal(matchesExcludeGlob('packages/a/node_modules/x.js', 'node_modules'), true);
  assert.equal(matchesExcludeGlob('coordination/evidence/run/log.txt', 'coordination/evidence'), true);
  assert.equal(matchesExcludeGlob('coordination/status/team-d.md', 'coordination/evidence'), false);
  assert.equal(matchesExcludeGlob('packages/contracts/models.ts', 'packages/contracts/models.ts'), true);
  assert.equal(matchesExcludeGlob('packages/contracts/budget.ts', 'packages/contracts/models.ts'), false);
  assert.equal(matchesExcludeGlob('coordination/evidence/a/b.raw', 'coordination/evidence/**/*.raw'), true);
  assert.equal(matchesExcludeGlob('coordination/evidence/a/b.txt', 'coordination/evidence/**/*.raw'), false);
});

test('the gateway package and the scripts directory are clean of prohibited references', () => {
  const result = scanDirectory(REPO_ROOT);
  const mine = result.hits.filter(
    (h) => h.file.startsWith('packages/gateway/') || h.file.startsWith('scripts/'),
  );
  assert.deepEqual(
    mine,
    [],
    `Team D owned files must be clean, found: ${mine.map((h) => `${h.file}:${h.line}`).join(', ')}`,
  );
});

test('the real repository scan reaches the whole repo and skips nothing that Team D owns', () => {
  const result = scanDirectory(REPO_ROOT);
  assert.ok(result.files_scanned > 20, 'the scanner should be reaching the whole repo');

  // A skipped file is a file that is NOT being policy-scanned, so nothing we own may
  // ever be on this list. Files owned by other teams are reported as findings in
  // coordination/status/team-d.md rather than asserted here, because this repo is
  // being written by several teams concurrently.
  const oursSkipped = result.skipped.filter(
    (s) => s.file.startsWith('packages/gateway/') || s.file.startsWith('scripts/'),
  );
  assert.deepEqual(
    oursSkipped,
    [],
    `Team D files must all be scannable, skipped: ${oursSkipped.map((s) => s.file).join(', ')}`,
  );
  assert.match(formatScanReport(result), /scanned \d+ file\(s\)/);
  assert.match(formatScanReport(result), /PASS: no prohibited|FAIL: \d+ prohibited/);
});
