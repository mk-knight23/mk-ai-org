#!/usr/bin/env node
/**
 * Detects assertions that cannot fail because they wrap an async call in a sync callback.
 *
 * WHY THIS EXISTS, and why the type checker is not enough.
 *
 * During the AsyncSqlClient port, the red team found this in the DB-level self-approval test —
 * the most security-critical assertion in that file:
 *
 *     assert.throws(() => { client.run('INSERT ... decided_by = requested_by') });
 *
 * Once `run` became async it returns a rejected promise, and the rejection lands *after*
 * `assert.throws` has already returned. The assertion passes unconditionally. The test claimed
 * the database refuses a self-approval and verified nothing at all.
 *
 * `tsc` cannot see this. Verified directly against this repository's own strict config: a probe
 * containing both `assert.throws(() => { asyncCall(); })` and the `doesNotThrow` variant produced
 * **zero** type errors. `() => { f(); }` is a perfectly legal void-returning function, and
 * TypeScript has no built-in no-floating-promises rule. So the safety net we leaned on for the
 * whole async port has exactly this hole in it, and it is worst precisely where it matters most:
 * a vacuous assertion is indistinguishable from a passing one.
 *
 * `assert.doesNotThrow(() => asyncCall())` is the subtler sibling and is arguably worse — it looks
 * like proof that an operation succeeded, when absence of a synchronous throw proves nothing about
 * a promise. The fix is `await assert.rejects(...)` / `await assert.doesNotReject(...)`, and for
 * the latter, an assertion afterwards that the write actually landed.
 *
 * DETECTION RULE, deliberately narrow to stay low-noise: flag `assert.throws(` or
 * `assert.doesNotThrow(` whose callback body calls an identifier that is `await`ed somewhere else
 * in the same file. Being awaited elsewhere is strong, file-local evidence that the call is async.
 * No cross-file analysis, no type information, no dependencies.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const THIS_FILE = fileURLToPath(import.meta.url);
const REPO_ROOT = resolve(dirname(THIS_FILE), '..');
const SKIP_DIRS = new Set(['node_modules', '.git', 'data', 'coordination']);

/** This file necessarily contains the very patterns it hunts for, inside comments and fixtures. */
const ALLOWLIST = new Set(['scripts/scan-vacuous-asserts.ts', 'tests/scripts/scan-vacuous-asserts.test.ts']);

const SYNC_ASSERT = /\bassert\.(throws|doesNotThrow)\s*\(/;
/** Identifiers awaited anywhere in the file: `await foo(`, `await obj.foo(`. */
const AWAITED_CALL = /\bawait\s+(?:[A-Za-z_$][\w$]*\s*\.\s*)*([A-Za-z_$][\w$]*)\s*\(/g;
/** Calls appearing inside the assertion's callback body. */
const ANY_CALL = /(?:^|[^.\w$])(?:[A-Za-z_$][\w$]*\s*\.\s*)*([A-Za-z_$][\w$]*)\s*\(/g;

export interface VacuousFinding {
  readonly file: string;
  readonly line: number;
  readonly assertion: string;
  /** The awaited-elsewhere identifier that makes this suspicious. */
  readonly asyncCall: string;
}

function awaitedIdentifiers(text: string): Set<string> {
  const names = new Set<string>();
  for (const m of text.matchAll(AWAITED_CALL)) {
    if (m[1] !== undefined) names.add(m[1]);
  }
  return names;
}

/** Collect the assertion's argument text, balancing parens across lines. */
function callbackBody(lines: readonly string[], startLine: number): string {
  let depth = 0;
  let started = false;
  const parts: string[] = [];
  for (let i = startLine; i < Math.min(lines.length, startLine + 25); i++) {
    const line = lines[i] ?? '';
    parts.push(line);
    for (const ch of line) {
      if (ch === '(') {
        depth++;
        started = true;
      } else if (ch === ')') depth--;
    }
    if (started && depth <= 0) break;
  }
  return parts.join('\n');
}

export function scanText(text: string, relPath: string): VacuousFinding[] {
  const awaited = awaitedIdentifiers(text);
  if (awaited.size === 0) return [];

  const lines = text.split('\n');
  const findings: VacuousFinding[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    const trimmed = line.trim();
    if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) continue;

    const hit = line.match(SYNC_ASSERT);
    if (hit === null) continue;

    const body = callbackBody(lines, i);
    for (const call of body.matchAll(ANY_CALL)) {
      const name = call[1];
      if (name === undefined) continue;
      if (name === 'throws' || name === 'doesNotThrow' || name === 'assert') continue;
      if (awaited.has(name)) {
        findings.push({ file: relPath, line: i + 1, assertion: hit[1] ?? 'throws', asyncCall: name });
        break;
      }
    }
  }
  return findings;
}

export function scanDir(root: string): VacuousFinding[] {
  const out: VacuousFinding[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir)) {
      const abs = join(dir, entry);
      const rel = relative(root, abs);
      if (SKIP_DIRS.has(entry)) continue;
      const st = statSync(abs);
      if (st.isDirectory()) walk(abs);
      else if (st.isFile() && abs.endsWith('.ts') && !ALLOWLIST.has(rel)) {
        out.push(...scanText(readFileSync(abs, 'utf8'), rel));
      }
    }
  };
  walk(root);
  return out;
}

const isCli = process.argv[1] !== undefined && resolve(process.argv[1]) === THIS_FILE;
if (isCli) {
  const target = process.argv[2] !== undefined ? resolve(process.argv[2]) : REPO_ROOT;
  const findings = scanDir(target);
  if (findings.length === 0) {
    console.log('vacuous-assert scan: CLEAN');
    process.exit(0);
  }
  for (const f of findings) {
    console.error(
      `${f.file}:${f.line}: assert.${f.assertion}() wraps '${f.asyncCall}()', which is awaited elsewhere in this file — ` +
        `use await assert.${f.assertion === 'throws' ? 'rejects' : 'doesNotReject'}() instead`,
    );
  }
  console.error(`vacuous-assert scan: ${findings.length} finding(s) — FAIL`);
  process.exit(1);
}
