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
 * DETECTION RULE. Flag `assert.throws(` or `assert.doesNotThrow(` whose callback body calls an
 * identifier that is known to be async from EITHER of two sources:
 *
 *   1. it is `await`ed somewhere else in the same file, or
 *   2. it is declared async anywhere in the repository — `async function name`,
 *      `name: async (`, `name = async (`, or a signature returning `Promise<`.
 *
 * Source 2 exists because the red team found the blind spot in source 1 alone, and it was the
 * dangerous half: a file where EVERY call was left synchronous has no surviving `await` to serve
 * as evidence, so the same-file heuristic reported CLEAN. That is exactly what a *fully*
 * mis-ported file looks like. Catching partial ports while missing total ones is backwards, since
 * the total case is worse. A repo-wide set of async identifiers closes it without needing type
 * information or a dependency.
 *
 * A sync function sharing a name with an async one elsewhere yields a false positive, and this
 * repository has a real instance of it: `SqliteClient.run` is synchronous while
 * `AsyncSqliteClient.run` is not, and both are legitimately tested. So there is a line-level
 * opt-out — `// sync-ok: <reason>` on the assertion line or the line above — and the reason is
 * MANDATORY. A bare marker does not suppress anything.
 *
 * That is a deliberate departure from this repo's rule that "adding an exclusion is not an
 * acceptable fix". The earlier exclusions hid real violations; this one records a case where the
 * heuristic is wrong about correct code. The distinction that matters: an unexplained
 * file-level exclusion removes a file from scrutiny invisibly, whereas a line-level marker with a
 * stated reason stays in the diff and can be argued with. A gate that cries wolf gets switched
 * off, which would cost more than the false positives do.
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

/** Declarations that make an identifier async, independent of any call site. */
const ASYNC_DECLS: readonly RegExp[] = Object.freeze([
  /\basync\s+function\s+([A-Za-z_$][\w$]*)/g,
  /\b([A-Za-z_$][\w$]*)\s*:\s*async\s*[(<]/g,
  /\b([A-Za-z_$][\w$]*)\s*=\s*async\s*[(<]/g,
  /\basync\s+([A-Za-z_$][\w$]*)\s*\(/g,
  /\b([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*:\s*Promise</g,
]);

/**
 * `// sync-ok: <reason>` suppresses one assertion. The reason is mandatory — a bare marker
 * suppresses nothing, so an exemption cannot be added without saying why.
 */
export function hasSyncOptOut(line: string): boolean {
  const m = line.match(/\/\/\s*sync-ok\s*:\s*(\S.*)$/);
  return m !== null && (m[1] ?? '').trim().length > 0;
}

function awaitedIdentifiers(text: string): Set<string> {
  const names = new Set<string>();
  for (const m of text.matchAll(AWAITED_CALL)) {
    if (m[1] !== undefined) names.add(m[1]);
  }
  return names;
}

/** Every identifier declared async anywhere under `root`. Closes the total-mis-port blind spot. */
export function asyncIdentifiers(root: string): Set<string> {
  const names = new Set<string>();
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir)) {
      if (SKIP_DIRS.has(entry)) continue;
      const abs = join(dir, entry);
      const st = statSync(abs);
      if (st.isDirectory()) walk(abs);
      else if (st.isFile() && abs.endsWith('.ts')) {
        const text = readFileSync(abs, 'utf8');
        for (const re of ASYNC_DECLS) {
          for (const m of text.matchAll(re)) {
            if (m[1] !== undefined) names.add(m[1]);
          }
        }
      }
    }
  };
  walk(root);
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

export function scanText(text: string, relPath: string, knownAsync?: ReadonlySet<string>): VacuousFinding[] {
  const awaited = awaitedIdentifiers(text);
  for (const name of knownAsync ?? []) awaited.add(name);
  if (awaited.size === 0) return [];

  const lines = text.split('\n');
  const findings: VacuousFinding[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    const trimmed = line.trim();
    if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) continue;

    const hit = line.match(SYNC_ASSERT);
    if (hit === null) continue;
    if (hasSyncOptOut(line) || hasSyncOptOut(lines[i - 1] ?? '')) continue;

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
  // Collected once for the whole tree, so a file with no surviving `await` of its own is still
  // checked against what the rest of the repository declares async.
  const knownAsync = asyncIdentifiers(root);
  const out: VacuousFinding[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir)) {
      const abs = join(dir, entry);
      const rel = relative(root, abs);
      if (SKIP_DIRS.has(entry)) continue;
      const st = statSync(abs);
      if (st.isDirectory()) walk(abs);
      else if (st.isFile() && abs.endsWith('.ts') && !ALLOWLIST.has(rel)) {
        out.push(...scanText(readFileSync(abs, 'utf8'), rel, knownAsync));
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
