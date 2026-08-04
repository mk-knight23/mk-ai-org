/**
 * Structural and policy validator for the n8n workflow exports in ./workflows.
 *
 * This file is the evidence that those workflows are correct. n8n is NOT running in
 * this build (no Docker, no VPS, no encryption key, no webhook host), so nothing here
 * executes a workflow and no claim about runtime behaviour is made. What is proved is
 * shape, wiring, ordering and policy compliance.
 *
 * Public entry point: everything from ./workflow-specs.ts, ./checks-structure.ts and
 * ./checks-policy.ts is re-exported here so callers and tests have one import site.
 *
 * Node v26 native TypeScript: erasable syntax only, zero npm dependencies.
 * CLI:  node automation/n8n/validate-workflows.ts   (exit 1 on any finding)
 */

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Finding, WorkflowSpec } from './workflow-specs.ts';
import { WORKFLOW_SPECS, finding } from './workflow-specs.ts';
import type { N8nWorkflow } from './workflow-graph.ts';
import { isPlainObject } from './workflow-graph.ts';
import {
  checkConnectionsResolve,
  checkNoOrphanNodes,
  checkNoPinnedData,
  checkScheduleTimezone,
  checkSingleTriggerOfExpectedKind,
  checkStructure,
  checkUniqueNodeIds,
  checkUniqueNodeNames,
} from './checks-structure.ts';
import {
  checkApprovalGateDominatesSideEffects,
  checkContractLiterals,
  checkExecutionDataRetention,
  checkIdempotencyGuardDominatesMutations,
  checkModelCallsUseAliases,
  checkNoDirectProviderHostnames,
  checkNoLiteralSecrets,
  checkNoProhibitedProviders,
  checkWebhookSecretVerification,
} from './checks-policy.ts';

export * from './workflow-specs.ts';
export * from './checks-structure.ts';
export * from './checks-policy.ts';

export interface CheckDefinition {
  name: string;
  run: (wf: N8nWorkflow, spec: WorkflowSpec) => Finding[];
}

/** Every graph/policy check, in the order the report prints them. */
export const CHECKS: readonly CheckDefinition[] = [
  { name: 'unique-node-ids', run: (wf) => checkUniqueNodeIds(wf) },
  { name: 'unique-node-names', run: (wf) => checkUniqueNodeNames(wf) },
  { name: 'connections-resolve', run: (wf) => checkConnectionsResolve(wf) },
  { name: 'no-orphan-nodes', run: (wf) => checkNoOrphanNodes(wf) },
  { name: 'trigger', run: (wf, spec) => checkSingleTriggerOfExpectedKind(wf, spec) },
  { name: 'schedule-timezone', run: (wf, spec) => checkScheduleTimezone(wf, spec) },
  { name: 'webhook-secret', run: (wf) => checkWebhookSecretVerification(wf) },
  { name: 'no-literal-secrets', run: (wf) => checkNoLiteralSecrets(wf) },
  { name: 'prohibited-providers', run: (wf) => checkNoProhibitedProviders(wf) },
  { name: 'model-aliases', run: (wf) => checkModelCallsUseAliases(wf) },
  { name: 'gateway-only', run: (wf) => checkNoDirectProviderHostnames(wf) },
  { name: 'approval-gate', run: (wf) => checkApprovalGateDominatesSideEffects(wf) },
  { name: 'idempotency-guard', run: (wf, spec) => checkIdempotencyGuardDominatesMutations(wf, spec) },
  { name: 'contract-literals', run: (wf, spec) => checkContractLiterals(wf, spec) },
  { name: 'execution-retention', run: (wf, spec) => checkExecutionDataRetention(wf, spec) },
  { name: 'no-pinned-data', run: (wf) => checkNoPinnedData(wf) },
];

/** 'structure' runs first and can short-circuit, so it is not in CHECKS. */
export const TOTAL_CHECK_COUNT = CHECKS.length + 1;

export function validateWorkflow(raw: unknown, spec: WorkflowSpec): Finding[] {
  const structure = checkStructure(raw);
  const fatal = structure.some((f) => f.check === 'structure' && /nodes|connections|not a JSON object/.test(f.message));
  if (fatal) return structure;
  const wf = raw as N8nWorkflow;
  const findings: Finding[] = [...structure];
  for (const check of CHECKS) {
    for (const item of check.run(wf, spec)) findings.push(item);
  }
  return findings;
}

export interface WorkflowReport {
  file: string;
  name: string;
  nodeCount: number;
  findings: Finding[];
}

export interface ValidationResult {
  ok: boolean;
  reports: WorkflowReport[];
  errors: string[];
}

export const WORKFLOW_DIR = join(import.meta.dirname, 'workflows');

export function validateAll(dir: string = WORKFLOW_DIR): ValidationResult {
  const reports: WorkflowReport[] = [];
  const errors: string[] = [];
  const present = readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .sort();
  const declared = WORKFLOW_SPECS.map((s) => s.file);
  for (const file of present) {
    if (!declared.includes(file)) errors.push('workflows/' + file + ' has no entry in WORKFLOW_SPECS');
  }
  for (const spec of WORKFLOW_SPECS) {
    if (!present.includes(spec.file)) {
      errors.push('WORKFLOW_SPECS declares ' + spec.file + ' but the file does not exist');
      continue;
    }
    const text = readFileSync(join(dir, spec.file), 'utf8');
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      reports.push({
        file: spec.file,
        name: '(unparsed)',
        nodeCount: 0,
        findings: [finding('json', 'P0', 'invalid JSON: ' + String(error))],
      });
      continue;
    }
    const findings = validateWorkflow(parsed, spec);
    const wf = parsed as N8nWorkflow;
    reports.push({
      file: spec.file,
      name: isPlainObject(parsed) && typeof wf.name === 'string' ? wf.name : '(unnamed)',
      nodeCount: Array.isArray(wf.nodes) ? wf.nodes.length : 0,
      findings,
    });
  }
  const ok = errors.length === 0 && reports.every((r) => r.findings.length === 0);
  return { ok, reports, errors };
}

export function formatResult(result: ValidationResult): string {
  const lines: string[] = [];
  lines.push('n8n workflow validator — automation/n8n/workflows');
  lines.push('NOTE: this validates structure and policy only. No workflow was executed.');
  lines.push('');
  for (const report of result.reports) {
    const status = report.findings.length === 0 ? 'PASS' : 'FAIL';
    lines.push(
      status + '  ' + report.file.padEnd(28) + report.nodeCount.toString().padStart(3) + ' nodes  ' + report.name,
    );
    for (const f of report.findings) {
      lines.push('      [' + f.severity + '] ' + f.check + (f.node === undefined ? '' : ' @ "' + f.node + '"') + ': ' + f.message);
    }
  }
  for (const error of result.errors) lines.push('FAIL  inventory: ' + error);
  lines.push('');
  const failed = result.reports.filter((r) => r.findings.length > 0).length;
  const totalFindings = result.reports.reduce((sum, r) => sum + r.findings.length, 0);
  lines.push(
    'workflows: ' + String(result.reports.length) + '  passing: ' + String(result.reports.length - failed) + '  failing: ' + String(failed) + '  findings: ' + String(totalFindings) + '  inventory errors: ' + String(result.errors.length),
  );
  lines.push('checks per workflow: ' + String(TOTAL_CHECK_COUNT));
  lines.push(result.ok ? 'RESULT: OK' : 'RESULT: FAILED');
  return lines.join('\n');
}

function isDirectRun(): boolean {
  const entry = process.argv[1];
  return typeof entry === 'string' && entry.endsWith('validate-workflows.ts');
}

if (isDirectRun()) {
  const result = validateAll();
  process.stdout.write(formatResult(result) + '\n');
  process.exit(result.ok ? 0 : 1);
}
