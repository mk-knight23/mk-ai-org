/**
 * P0 POLICY GATE — prohibited provider scanner.
 *
 * Walks the repository and fails the build if any file references a provider that
 * is not on ALLOWED_PROVIDERS. The patterns and the exclusion list are owned by
 * the frozen contract in packages/contracts/models.ts; this script deliberately
 * defines neither, so the policy can only be changed in one place.
 *
 * Run:   node scripts/scan-prohibited-providers.ts [rootDir]
 * Exit:  0 = clean, 1 = at least one violation, 2 = the scan itself failed.
 *
 * Design choice worth knowing: the scanner scans everything except a small list of
 * known-binary extensions, rather than only scanning an allowlist of text
 * extensions. A policy gate that silently ignores an unfamiliar file type is not a
 * gate. Anything it does skip is counted and reported, never dropped in silence.
 */

import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { PROHIBITED_PROVIDER_PATTERNS, SCAN_EXCLUDE_GLOBS } from '../packages/contracts/models.ts';

/**
 * Extensions never worth scanning as text. Lowercase, without the dot.
 * Lockfiles are deliberately NOT here: they are text, they name every dependency,
 * and a banned vendor slipping in through a transitive package is exactly the kind
 * of thing this gate exists to catch.
 */
const BINARY_EXTENSIONS: ReadonlySet<string> = new Set([
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'tiff', 'ico', 'icns', 'pdf',
  'zip', 'gz', 'tgz', 'bz2', 'xz', '7z', 'rar', 'jar', 'war',
  'woff', 'woff2', 'ttf', 'otf', 'eot',
  'mp3', 'mp4', 'm4a', 'mov', 'avi', 'wav', 'flac', 'ogg', 'webm', 'mkv',
  'so', 'dylib', 'dll', 'exe', 'bin', 'node', 'wasm', 'o', 'a', 'class', 'pyc',
  'sqlite', 'sqlite3', 'db', 'pack', 'idx',
]);

const MAX_BYTES = 5 * 1024 * 1024;
const NUL_SNIFF_BYTES = 8192;

export interface ScanHit {
  /** Repo-relative POSIX path. */
  readonly file: string;
  /** 1-based line number. */
  readonly line: number;
  readonly match: string;
}

export interface SkippedFile {
  readonly file: string;
  readonly reason: string;
}

export interface ScanResult {
  readonly root: string;
  readonly hits: readonly ScanHit[];
  readonly files_scanned: number;
  readonly files_excluded: number;
  readonly skipped: readonly SkippedFile[];
}

function toPosix(relPath: string): string {
  return relPath.split(path.sep).join('/');
}

const REGEX_METACHARS = '.+^${}()|[]\\';

/**
 * Converts one glob to an anchored RegExp in a single character-walking pass.
 * Written this way rather than as chained String.replace calls with sentinel
 * placeholders, because sentinel tricks are how stray control characters end up
 * embedded in your own source file.
 */
function globToRegExp(glob: string): RegExp {
  let out = '';
  let i = 0;
  while (i < glob.length) {
    const ch = glob[i];
    if (ch === '*') {
      if (glob[i + 1] === '*') {
        if (glob[i + 2] === '/') {
          out += '(?:.*/)?';
          i += 3;
          continue;
        }
        out += '.*';
        i += 2;
        continue;
      }
      out += '[^/]*';
      i += 1;
      continue;
    }
    if (ch === '?') {
      out += '[^/]';
      i += 1;
      continue;
    }
    out += REGEX_METACHARS.includes(ch) ? `\\${ch}` : ch;
    i += 1;
  }
  return new RegExp(`^${out}$`);
}

/**
 * Matches a repo-relative POSIX path against one SCAN_EXCLUDE_GLOBS entry.
 * A bare name with no slash matches any path segment, so 'node_modules' excludes
 * nested copies. A directory entry also excludes everything beneath it.
 */
export function matchesExcludeGlob(relPath: string, glob: string): boolean {
  if (glob.length === 0) return false;
  if (glob.includes('*') || glob.includes('?')) return globToRegExp(glob).test(relPath);
  if (relPath === glob || relPath.startsWith(`${glob}/`)) return true;
  if (!glob.includes('/')) return relPath.split('/').includes(glob);
  return false;
}

function isExcluded(relPath: string, excludeGlobs: readonly string[]): boolean {
  return excludeGlobs.some((glob) => matchesExcludeGlob(relPath, glob));
}

function looksBinary(buffer: Buffer): boolean {
  const limit = Math.min(buffer.length, NUL_SNIFF_BYTES);
  for (let i = 0; i < limit; i += 1) {
    if (buffer[i] === 0) return true;
  }
  return false;
}

/**
 * Single pass, applying the frozen patterns to the lowercased line.
 *
 * HISTORY, so nobody re-adds the thing that was removed. This function briefly ran a
 * second pass over a copy of each line with token delimiters (`_ . - / \`) flattened
 * to spaces. That existed to compensate for a real defect: the frozen patterns were
 * once `\b`-anchored, and `\b` never fires between an underscore and a letter because
 * underscore is a word character, so a raw scan could not see a leaked credential
 * written as <VENDOR>_API_KEY= in an env file or a compose environment block.
 *
 * Agent 02 fixed that at the source on 2026-08-04: the patterns now use
 * `(?<![a-z0-9])` / `(?![a-z0-9])`, so `_ - . /` all count as boundaries.
 *
 * The second pass was then measured rather than assumed, over 139,776 adversarial
 * synthetic strings (vendor and approved tokens crossed with prefixes, suffixes,
 * delimiters and wrappers) plus all 37,526 lines of this repository:
 *
 *   matches the flattened pass found that the raw pass missed:  0
 *   matches the raw pass found that the flattened pass missed:  48,143
 *
 * Zero gain is not a coincidence. Flattening only ever replaces one non-`[a-z0-9]`
 * character with another, and the boundary lookarounds cannot tell those apart, so
 * flattening can never enable a boundary that the delimiter itself did not already
 * enable. Meanwhile it destroys every pattern containing an internal literal
 * delimiter. The flattened pass is therefore strictly dominated by the raw pass, and
 * carrying it would be pure cost for no coverage. Removed.
 */
function scanText(text: string, relPath: string): readonly ScanHit[] {
  const hits: ScanHit[] = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const lower = lines[i].toLowerCase();
    for (const pattern of PROHIBITED_PROVIDER_PATTERNS) {
      const match = lower.match(pattern);
      if (match) hits.push({ file: relPath, line: i + 1, match: match[0] });
    }
  }
  return hits;
}

interface WalkState {
  hits: ScanHit[];
  scanned: number;
  excluded: number;
  skipped: SkippedFile[];
}

function walk(
  root: string,
  dirAbs: string,
  excludeGlobs: readonly string[],
  state: WalkState,
): void {
  for (const entry of readdirSync(dirAbs, { withFileTypes: true })) {
    const abs = path.join(dirAbs, entry.name);
    const rel = toPosix(path.relative(root, abs));
    if (isExcluded(rel, excludeGlobs)) {
      state.excluded += 1;
      continue;
    }
    if (entry.isSymbolicLink()) {
      state.skipped.push({ file: rel, reason: 'symlink not followed' });
      continue;
    }
    if (entry.isDirectory()) {
      walk(root, abs, excludeGlobs, state);
      continue;
    }
    if (!entry.isFile()) {
      state.skipped.push({ file: rel, reason: 'not a regular file' });
      continue;
    }
    const ext = path.extname(entry.name).slice(1).toLowerCase();
    if (BINARY_EXTENSIONS.has(ext)) {
      state.skipped.push({ file: rel, reason: `binary extension .${ext}` });
      continue;
    }
    const size = statSync(abs).size;
    if (size > MAX_BYTES) {
      state.skipped.push({ file: rel, reason: `larger than ${MAX_BYTES} bytes (${size})` });
      continue;
    }
    const buffer = readFileSync(abs);
    if (looksBinary(buffer)) {
      state.skipped.push({ file: rel, reason: 'contains a NUL byte, treated as binary' });
      continue;
    }
    state.scanned += 1;
    state.hits.push(...scanText(buffer.toString('utf8'), rel));
  }
}

/** Scans a directory tree. Pure: returns findings, prints nothing, exits nothing. */
export function scanDirectory(
  root: string,
  excludeGlobs: readonly string[] = SCAN_EXCLUDE_GLOBS,
): ScanResult {
  const absRoot = path.resolve(root);
  const state: WalkState = { hits: [], scanned: 0, excluded: 0, skipped: [] };
  walk(absRoot, absRoot, excludeGlobs, state);
  return Object.freeze({
    root: absRoot,
    hits: Object.freeze(state.hits),
    files_scanned: state.scanned,
    files_excluded: state.excluded,
    skipped: Object.freeze(state.skipped),
  });
}

export function formatScanReport(result: ScanResult): string {
  const lines: string[] = [];
  for (const hit of result.hits) {
    lines.push(`${hit.file}:${hit.line}: ${hit.match}`);
  }
  for (const skip of result.skipped) {
    lines.push(`SKIPPED ${skip.file}: ${skip.reason}`);
  }
  lines.push(
    `scanned ${result.files_scanned} file(s), excluded ${result.files_excluded} path(s) by policy, skipped ${result.skipped.length}`,
  );
  lines.push(
    result.hits.length === 0
      ? 'PASS: no prohibited provider references found'
      : `FAIL: ${result.hits.length} prohibited provider reference(s) found`,
  );
  return `${lines.join('\n')}\n`;
}

/** Process exit code for a result. 0 clean, 1 violations. */
export function exitCodeFor(result: ScanResult): 0 | 1 {
  return result.hits.length === 0 ? 0 : 1;
}

function main(): void {
  const root = process.argv[2] ?? path.resolve(import.meta.dirname, '..');
  try {
    const result = scanDirectory(root);
    process.stdout.write(formatScanReport(result));
    process.exitCode = exitCodeFor(result);
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`SCAN ERROR: ${message}\n`);
    process.exitCode = 2;
  }
}

if (process.argv[1] === import.meta.filename) main();
