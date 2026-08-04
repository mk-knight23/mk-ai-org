#!/usr/bin/env node
/**
 * Secrets scanner. Owner: Agent 02 Security and Governance Director.
 * Exits 1 on any finding. Never prints a matched secret value — only its location and shape.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, extname, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const THIS_FILE = fileURLToPath(import.meta.url);
const REPO_ROOT = resolve(dirname(THIS_FILE), '..');

const SKIP_DIRS = new Set(['node_modules', '.git', 'data', 'coordination/evidence']);

/** `.env.example` holds NAMES only; an empty value there is correct, not a finding. */
const ALLOWLIST_FILES = new Set(['.env.example', 'scripts/scan-secrets.ts']);

const BINARY_EXT = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.pdf', '.zip', '.gz', '.tar',
  '.sqlite', '.woff', '.woff2', '.ico', '.mp4', '.age', '.gpg',
]);

interface Rule {
  readonly name: string;
  readonly re: RegExp;
}

const RULES: readonly Rule[] = Object.freeze([
  { name: 'telegram_bot_token', re: /\b\d{8,12}:[A-Za-z0-9_-]{30,}\b/ },
  { name: 'aws_access_key_id', re: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: 'generic_sk_key', re: /\bsk-[A-Za-z0-9]{16,}\b/ },
  { name: 'private_key_block', re: /-----BEGIN (?:RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----/ },
  { name: 'jwt', re: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/ },
  { name: 'slack_token', re: /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/ },
  { name: 'github_pat', re: /\bgh[pousr]_[A-Za-z0-9]{30,}\b/ },
  // An assignment whose right-hand side is a long literal (not an env reference or placeholder).
  {
    name: 'assigned_literal_secret',
    re: /\b(?:api[_-]?key|apikey|secret|password|passwd|token|access[_-]?key)\b["'\s]*[:=]\s*["'][^"'\s${}<>]{16,}["']/i,
  },
]);

/** Values that look like secrets but are declared references or obvious placeholders. */
const FALSE_POSITIVE = /os\.environ|process\.env|\$\{|\$\(|<[A-Z_]+>|xxx+|changeme|your[_-]|example|placeholder|REDACTED|\bnull\b/i;

export interface Finding {
  readonly file: string;
  readonly line: number;
  readonly rule: string;
  /** Shape only — length and character class. Never the value. */
  readonly shape: string;
}

function shapeOf(match: string): string {
  return `len=${match.length} class=${/^[A-Za-z0-9_-]+$/.test(match) ? 'alnum' : 'mixed'}`;
}

function shouldSkipDir(rel: string): boolean {
  for (const skip of SKIP_DIRS) {
    if (rel === skip || rel.startsWith(`${skip}/`)) return true;
  }
  return false;
}

/**
 * Extensions we expect to be scannable source. A file with one of these that cannot be scanned
 * is a defect, not a binary asset.
 */
const SOURCE_EXT = new Set([
  '.ts', '.js', '.mjs', '.cjs', '.json', '.yaml', '.yml', '.md', '.sql', '.sh',
]);

export interface SkippedFile {
  readonly file: string;
  readonly reason: string;
  /** true when the file looks like source, which makes the skip a defect rather than expected. */
  readonly unexpected: boolean;
}

/**
 * Files that could not be scanned. A silent skip is indistinguishable from a clean pass, which
 * makes it the most dangerous result a scanner can produce: one stray NUL byte in a source file
 * removes that file from the security suite and nothing says so. That happened three times during
 * the Phase 1 build — to this scanner's own test file, to a red-team test file, and to Team D's
 * scanner, which skipped itself. Skips are now reported out loud, and a skipped SOURCE file fails
 * the run rather than passing quietly.
 */
const skipped: SkippedFile[] = [];

export function takeSkipped(): readonly SkippedFile[] {
  return [...skipped];
}

export function resetSkipped(): void {
  skipped.length = 0;
}

function recordSkip(relPath: string, absPath: string, reason: string): Finding[] {
  skipped.push({
    file: relPath,
    reason,
    unexpected: SOURCE_EXT.has(extname(absPath).toLowerCase()),
  });
  return [];
}

export function scanFile(absPath: string, relPath: string): Finding[] {
  if (ALLOWLIST_FILES.has(relPath)) return [];
  if (BINARY_EXT.has(extname(absPath).toLowerCase())) return [];

  let text: string;
  try {
    text = readFileSync(absPath, 'utf8');
  } catch (err: unknown) {
    return recordSkip(relPath, absPath, `unreadable: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (text.includes(String.fromCharCode(0))) {
    return recordSkip(relPath, absPath, 'contains a NUL byte, treated as binary');
  }

  const findings: Finding[] = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (FALSE_POSITIVE.test(line)) continue;
    for (const rule of RULES) {
      const m = line.match(rule.re);
      if (m) {
        findings.push({ file: relPath, line: i + 1, rule: rule.name, shape: shapeOf(m[0]) });
      }
    }
  }
  return findings;
}

export function scanDir(root: string): Finding[] {
  const out: Finding[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir)) {
      const abs = join(dir, entry);
      const rel = relative(root, abs);
      if (shouldSkipDir(rel)) continue;
      const st = statSync(abs);
      if (st.isDirectory()) walk(abs);
      else if (st.isFile()) out.push(...scanFile(abs, rel));
    }
  };
  walk(root);
  return out;
}

const isCli = process.argv[1] !== undefined && resolve(process.argv[1]) === THIS_FILE;
if (isCli) {
  const target = process.argv[2] !== undefined ? resolve(process.argv[2]) : REPO_ROOT;
  resetSkipped();
  const findings = scanDir(target);
  const skips = takeSkipped();

  for (const sk of skips) {
    console.error(`SKIPPED ${sk.file}: ${sk.reason}${sk.unexpected ? ' — THIS IS A SOURCE FILE AND IS NOW UNSCANNED' : ''}`);
  }
  const unexpected = skips.filter((sk) => sk.unexpected);

  if (findings.length === 0 && unexpected.length === 0) {
    console.log(`secrets-scan: CLEAN (${target}) — ${skips.length} expected skip(s)`);
    process.exit(0);
  }
  if (findings.length === 0) {
    console.error(`secrets-scan: ${unexpected.length} source file(s) could not be scanned — FAIL`);
    process.exit(1);
  }
  for (const f of findings) {
    console.error(`${f.file}:${f.line}: ${f.rule} (${f.shape})`);
  }
  console.error(`secrets-scan: ${findings.length} finding(s) — FAIL`);
  process.exit(1);
}
