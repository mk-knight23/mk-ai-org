#!/usr/bin/env node
/**
 * Phase gate runner. Owner: Agent 04 Evidence and QA Director.
 *
 * This is the only authority on gate status. It refuses to mark a gate PASS on the
 * basis of code existing: a requirement is satisfied only by a check that actually ran
 * in this process, or by an operator-signed evidence file for things software cannot
 * verify from here (a provisioned server, a live provider call, a real restore).
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const THIS_FILE = fileURLToPath(import.meta.url);
const ROOT = resolve(dirname(THIS_FILE), '..');

type ReqKind = 'test-suite' | 'script' | 'file' | 'operator-evidence';
type Status = 'pass' | 'fail' | 'blocked' | 'missing';

interface Requirement {
  readonly id: string;
  readonly kind: ReqKind;
  /** glob for test-suite, path for script/file, evidence key for operator-evidence */
  readonly target: string;
  readonly why: string;
}

interface Gate {
  readonly id: string;
  readonly title: string;
  readonly requires: readonly Requirement[];
}

interface ReqResult {
  readonly id: string;
  readonly kind: ReqKind;
  readonly target: string;
  readonly status: Status;
  readonly detail: string;
  readonly tests?: { pass: number; fail: number };
}

const GATES: readonly Gate[] = Object.freeze([
  {
    id: 'gate-0',
    title: 'Contracts frozen',
    requires: [
      { id: 'contracts-tests', kind: 'test-suite', target: 'packages/contracts/**/*.test.ts', why: 'transition table and provider policy behave as specified' },
      { id: 'env-example', kind: 'file', target: '.env.example', why: 'secret NAMES declared, no values' },
      { id: 'acceptance-matrix', kind: 'file', target: 'coordination/acceptance-matrix.md', why: 'QA acceptance criteria exist before implementation is judged' },
      { id: 'contract-models', kind: 'file', target: 'packages/contracts/models.ts', why: 'Chinese-model-only policy is codified' },
      { id: 'contract-task', kind: 'file', target: 'packages/contracts/task.ts', why: 'task state machine is codified' },
    ],
  },
  {
    id: 'gate-1',
    title: 'Foundation verified',
    requires: [
      { id: 'compose-file', kind: 'file', target: 'infra/docker-compose.yml', why: 'topology is defined and reviewable' },
      { id: 'harden-script', kind: 'file', target: 'infra/harden-server.sh', why: 'hardening is codified' },
      { id: 'server-provisioned', kind: 'operator-evidence', target: 'server-provisioned', why: 'a real host exists, hardened, firewalled, with private access' },
      { id: 'containers-running', kind: 'operator-evidence', target: 'containers-running', why: 'the compose stack actually starts on that host' },
    ],
  },
  {
    id: 'gate-2',
    title: 'Core services independently healthy',
    requires: [
      { id: 'core-tests', kind: 'test-suite', target: 'packages/core/**/*.test.ts', why: 'authoritative state logic is correct' },
      { id: 'gateway-tests', kind: 'test-suite', target: 'packages/gateway/**/*.test.ts', why: 'routing, policy and cost logic are correct' },
      { id: 'telegram-tests', kind: 'test-suite', target: 'packages/telegram/**/*.test.ts', why: 'command surface and auth are correct' },
      { id: 'reliability-tests', kind: 'test-suite', target: 'packages/reliability/**/*.test.ts', why: 'breaker, retry, budget, stop are correct' },
      { id: 'task-service-tests', kind: 'test-suite', target: 'packages/task-service/**/*.test.ts', why: 'the HTTP surface that joins core, reliability and the gateway' },
      { id: 'n8n-validator', kind: 'test-suite', target: 'automation/n8n/**/*.test.ts', why: 'workflow structure and policy compliance' },
      { id: 'service-health-live', kind: 'operator-evidence', target: 'service-health-live', why: 'each deployed service reports healthy on the host' },
    ],
  },
  {
    id: 'gate-3',
    title: 'Integrated workflows working',
    requires: [
      { id: 'redteam-tests', kind: 'test-suite', target: 'tests/redteam/**/*.test.ts', why: 'independent adversarial suite passes' },
      { id: 'e2e-telegram-task', kind: 'operator-evidence', target: 'e2e-telegram-task', why: 'a real Telegram message produced a real task id and result' },
      { id: 'e2e-provider-call', kind: 'operator-evidence', target: 'e2e-provider-call', why: 'an authenticated Chinese-provider call succeeded through the gateway' },
      { id: 'e2e-approval', kind: 'operator-evidence', target: 'e2e-approval', why: 'a real approval was issued, approved and consumed once' },
    ],
  },
  {
    id: 'gate-4',
    title: 'Reliability and security passed',
    requires: [
      { id: 'prohibited-scan', kind: 'script', target: 'scripts/scan-prohibited-providers.ts', why: 'P0: no western provider anywhere in the repo' },
      { id: 'secrets-scan', kind: 'script', target: 'scripts/scan-secrets.ts', why: 'no committed secret' },
      { id: 'vacuous-assert-scan', kind: 'script', target: 'scripts/scan-vacuous-asserts.ts', why: 'no assertion that cannot fail — the type checker is blind to this class' },
      { id: 'scanner-tests', kind: 'test-suite', target: 'tests/scripts/**/*.test.ts', why: 'the scanners themselves are proven able to fail' },
      { id: 'restart-recovery-live', kind: 'operator-evidence', target: 'restart-recovery-live', why: 'a real worker crash recovered without duplicating an external action' },
      { id: 'restore-tested-live', kind: 'operator-evidence', target: 'restore-tested-live', why: 'a real encrypted backup restored into an isolated target and passed health' },
      { id: 'rollback-tested-live', kind: 'operator-evidence', target: 'rollback-tested-live', why: 'a real deployment rolled back and returned to health' },
    ],
  },
  {
    id: 'gate-5',
    title: 'Production readiness',
    requires: [
      { id: 'cost-inside-budget', kind: 'operator-evidence', target: 'cost-inside-budget', why: 'measured monthly cost is inside the $10-20 envelope' },
      { id: 'evidence-index', kind: 'file', target: 'coordination/evidence-index.md', why: 'every claim maps to reproducible evidence' },
      { id: 'zero-p0', kind: 'operator-evidence', target: 'zero-p0-open', why: 'no unresolved P0 remains' },
    ],
  },
]);

interface SuiteOutcome {
  readonly status: Status;
  readonly detail: string;
  readonly tests: { readonly pass: number; readonly fail: number };
}

function runTestSuite(glob: string): SuiteOutcome {
  const r = spawnSync('node', ['--test', '--test-reporter=tap', glob], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 300_000,
  });
  const out = `${r.stdout ?? ''}${r.stderr ?? ''}`;
  const passMatch = out.match(/^# pass (\d+)$/m);
  const failMatch = out.match(/^# fail (\d+)$/m);
  const pass = passMatch ? Number(passMatch[1]) : 0;
  const fail = failMatch ? Number(failMatch[1]) : 0;

  if (!passMatch && !failMatch) {
    return { status: 'missing', detail: 'no test files matched or runner produced no summary', tests: { pass: 0, fail: 0 } };
  }
  if (pass === 0 && fail === 0) {
    return { status: 'missing', detail: 'zero tests discovered', tests: { pass, fail } };
  }
  return {
    status: fail === 0 ? 'pass' : 'fail',
    detail: `${pass} passed, ${fail} failed`,
    tests: { pass, fail },
  };
}

function runScript(rel: string): { status: Status; detail: string } {
  const abs = join(ROOT, rel);
  if (!existsSync(abs)) return { status: 'missing', detail: `${rel} does not exist` };
  const r = spawnSync('node', [abs], { cwd: ROOT, encoding: 'utf8', timeout: 120_000 });
  const tail = `${r.stdout ?? ''}${r.stderr ?? ''}`.trim().split('\n').slice(-3).join(' | ');
  return { status: r.status === 0 ? 'pass' : 'fail', detail: `exit=${r.status} ${tail}` };
}

interface EvidenceFile {
  readonly verified: boolean;
  readonly method: string;
  readonly verified_at: string;
  readonly notes?: string;
}

/**
 * Operator evidence lives in coordination/evidence/<key>.json and must be produced by an
 * actual verified run against real infrastructure. Absence means BLOCKED, never PASS.
 */
function checkOperatorEvidence(key: string): { status: Status; detail: string } {
  const abs = join(ROOT, 'coordination', 'evidence', `${key}.json`);
  if (!existsSync(abs)) {
    return { status: 'blocked', detail: `no evidence file coordination/evidence/${key}.json` };
  }
  try {
    const parsed = JSON.parse(readFileSync(abs, 'utf8')) as EvidenceFile;
    if (parsed.verified !== true) return { status: 'blocked', detail: `evidence present but verified=false` };
    return { status: 'pass', detail: `${parsed.method} at ${parsed.verified_at}` };
  } catch (err: unknown) {
    return { status: 'fail', detail: `unreadable evidence: ${err instanceof Error ? err.message : String(err)}` };
  }
}

function evaluate(): { results: Record<string, readonly ReqResult[]>; gateStatus: Record<string, string> } {
  const results: Record<string, readonly ReqResult[]> = {};
  const gateStatus: Record<string, string> = {};

  for (const gate of GATES) {
    const reqResults: ReqResult[] = [];
    for (const req of gate.requires) {
      if (req.kind === 'test-suite') {
        const r = runTestSuite(req.target);
        reqResults.push({ id: req.id, kind: req.kind, target: req.target, status: r.status, detail: r.detail, tests: r.tests });
      } else if (req.kind === 'script') {
        const r = runScript(req.target);
        reqResults.push({ id: req.id, kind: req.kind, target: req.target, ...r });
      } else if (req.kind === 'file') {
        const ok = existsSync(join(ROOT, req.target));
        reqResults.push({ id: req.id, kind: req.kind, target: req.target, status: ok ? 'pass' : 'missing', detail: ok ? 'present' : 'absent' });
      } else {
        const r = checkOperatorEvidence(req.target);
        reqResults.push({ id: req.id, kind: req.kind, target: req.target, ...r });
      }
    }
    results[gate.id] = reqResults;

    const anyFail = reqResults.some((r) => r.status === 'fail');
    const anyMissing = reqResults.some((r) => r.status === 'missing');
    const anyBlocked = reqResults.some((r) => r.status === 'blocked');
    const allPass = reqResults.every((r) => r.status === 'pass');

    if (allPass) gateStatus[gate.id] = 'PASS';
    else if (anyFail) gateStatus[gate.id] = 'FAIL';
    else if (anyMissing) gateStatus[gate.id] = 'INCOMPLETE';
    else if (anyBlocked) gateStatus[gate.id] = 'BLOCKED';
    else gateStatus[gate.id] = 'UNKNOWN';
  }
  return { results, gateStatus };
}

const { results, gateStatus } = evaluate();

const lines: string[] = [];
for (const gate of GATES) {
  lines.push(`\n${gate.id.toUpperCase()} — ${gate.title}: ${gateStatus[gate.id]}`);
  for (const r of results[gate.id]) {
    const mark = r.status === 'pass' ? 'PASS   ' : r.status === 'fail' ? 'FAIL   ' : r.status === 'blocked' ? 'BLOCKED' : 'MISSING';
    lines.push(`  [${mark}] ${r.id.padEnd(22)} ${r.detail}`);
  }
}

const totals = Object.values(results)
  .flat()
  .filter((r) => r.tests !== undefined)
  .reduce((acc, r) => ({ pass: acc.pass + (r.tests?.pass ?? 0), fail: acc.fail + (r.tests?.fail ?? 0) }), { pass: 0, fail: 0 });

lines.push(`\nAutomated tests executed by this run: ${totals.pass} passed, ${totals.fail} failed`);
lines.push('Note: a later gate cannot be treated as complete while an earlier gate is not PASS.');

const report = lines.join('\n');
console.log(report);

mkdirSync(join(ROOT, 'coordination', 'evidence'), { recursive: true });
writeFileSync(
  join(ROOT, 'coordination', 'evidence', 'gate-report.json'),
  `${JSON.stringify({ generated_by: 'scripts/run-gates.ts', gateStatus, results, totals }, null, 2)}\n`,
);
writeFileSync(join(ROOT, 'coordination', 'evidence', 'gate-report.txt'), `${report}\n`);

const hardFail = Object.values(gateStatus).includes('FAIL');
process.exit(hardFail ? 1 : 0);
