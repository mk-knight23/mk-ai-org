/**
 * Two-directional tests for the n8n workflow validator.
 *
 * Direction 1: every real workflow passes every check.
 * Direction 2: every check fires when its rule is broken. Each fixture starts from a
 * real, passing workflow and applies exactly one mutation, so a failure proves the
 * mutation caused it rather than some unrelated defect in a hand-written fixture.
 *
 * A validator that cannot fail is worthless, so the final test asserts that every
 * entry in CHECKS was exercised by a negative fixture.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { Finding, WorkflowSpec } from './validate-workflows.ts';
import {
  CHECKS,
  EXPECTED_TIMEZONE,
  TOTAL_CHECK_COUNT,
  WORKFLOW_DIR,
  WORKFLOW_SPECS,
  checkApprovalGateDominatesSideEffects,
  checkIdempotencyGuardDominatesMutations,
  validateAll,
  validateWorkflow,
} from './validate-workflows.ts';
import type { N8nNode, N8nWorkflow } from './workflow-graph.ts';
import { isMutatingNode, isSideEffectNode, triggerNodes } from './workflow-graph.ts';

// Built at runtime so this test file never contains a prohibited provider literal
// (the repo-wide P0 scanner reads file text, and this directory is not excluded).
const PROHIBITED_HOST = 'https://api.' + 'open' + 'ai' + '.com/v1/chat/completions';
const ALLOWED_PROVIDER_DIRECT_HOST = 'https://api.deepseek.com/v1/chat/completions';
const RAW_MODEL_ID = 'deepseek-chat';
const BOT_TOKEN_SHAPED = '123456789:' + 'AaBbCcDdEeFfGgHhIiJjKkLlMmNnOoPpQqRr';

const exercised = new Set<string>();

function specFor(file: string): WorkflowSpec {
  const spec = WORKFLOW_SPECS.find((s) => s.file === file);
  assert.ok(spec !== undefined, 'no spec declared for ' + file);
  return spec as WorkflowSpec;
}

function load(file: string): N8nWorkflow {
  return JSON.parse(readFileSync(join(WORKFLOW_DIR, file), 'utf8')) as N8nWorkflow;
}

function nodeNamed(wf: N8nWorkflow, name: string): N8nNode {
  const node = wf.nodes.find((n) => String(n.name) === name);
  assert.ok(node !== undefined, 'fixture expects a node named "' + name + '"');
  return node as N8nNode;
}

function addEdge(wf: N8nWorkflow, from: string, output: number, to: string): void {
  const outputs = wf.connections[from];
  assert.ok(outputs !== undefined, 'fixture expects connections for "' + from + '"');
  const branch = outputs.main[output];
  if (branch === null || branch === undefined) {
    outputs.main[output] = [{ node: to, type: 'main', index: 0 }];
  } else {
    branch.push({ node: to, type: 'main', index: 0 });
  }
}

/** Assert a check produced at least one finding, and record it as exercised. */
function expectFinding(findings: readonly Finding[], check: string): Finding {
  const hit = findings.find((f) => f.check === check);
  assert.ok(
    hit !== undefined,
    'expected a "' + check + '" finding, got: ' + (findings.length === 0 ? '(none)' : findings.map((f) => f.check + ': ' + f.message).join(' ; ')),
  );
  exercised.add(check);
  return hit as Finding;
}

function findingsFor(file: string, mutate: (wf: N8nWorkflow) => void): Finding[] {
  const wf = load(file);
  const spec = specFor(file);
  assert.deepEqual(validateWorkflow(wf, spec), [], file + ' must pass before mutation');
  mutate(wf);
  return validateWorkflow(wf, spec);
}

// ---------------------------------------------------------------------------
// Direction 1 — the real workflows
// ---------------------------------------------------------------------------

test('the workflow inventory matches WORKFLOW_SPECS and every workflow passes', () => {
  const result = validateAll();
  const detail = result.reports
    .flatMap((r) => r.findings.map((f) => r.file + ' [' + f.severity + '] ' + f.check + ': ' + f.message))
    .concat(result.errors);
  assert.deepEqual(detail, []);
  assert.equal(result.ok, true);
  assert.equal(result.reports.length, 8);
});

test('each workflow passes every individual check in isolation', () => {
  for (const spec of WORKFLOW_SPECS) {
    const wf = load(spec.file);
    for (const check of CHECKS) {
      assert.deepEqual(check.run(wf, spec), [], spec.file + ' failed check ' + check.name);
    }
  }
});

test('every workflow has exactly one trigger of its declared kind', () => {
  for (const spec of WORKFLOW_SPECS) {
    const triggers = triggerNodes(load(spec.file));
    assert.equal(triggers.length, 1, spec.file + ' trigger count');
  }
});

test('the approval-gate check is not vacuous: a real workflow contains a gated side effect', () => {
  const wf = load('05-email-intake-draft.json');
  const sideEffects = wf.nodes.filter(isSideEffectNode);
  assert.equal(sideEffects.length, 1);
  assert.equal(String(sideEffects[0].name), 'Send Approved Reply');
  assert.deepEqual(checkApprovalGateDominatesSideEffects(wf), []);
});

test('the idempotency check is not vacuous: guarded workflows contain many state changes', () => {
  for (const file of ['01-task-intake.json', '05-email-intake-draft.json']) {
    const wf = load(file);
    const guarded = wf.nodes.filter((n) => isMutatingNode(n) && !String(n.notes ?? '').includes('mk:idempotency-guard'));
    assert.ok(guarded.length >= 5, file + ' should have several guarded mutations, found ' + String(guarded.length));
    assert.deepEqual(checkIdempotencyGuardDominatesMutations(wf, specFor(file)), []);
  }
});

test('every schedule workflow declares the IST timezone', () => {
  for (const spec of WORKFLOW_SPECS) {
    const wf = load(spec.file);
    const settings = wf.settings as Record<string, unknown>;
    assert.equal(settings.timezone, EXPECTED_TIMEZONE, spec.file);
  }
});

// ---------------------------------------------------------------------------
// Direction 2 — every check fires on a broken fixture
// ---------------------------------------------------------------------------

test('invalid JSON is reported, not thrown', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mk-n8n-bad-'));
  writeFileSync(join(dir, '01-task-intake.json'), '{ "name": "broken", nodes: [ ');
  const result = validateAll(dir);
  assert.equal(result.ok, false);
  const report = result.reports.find((r) => r.file === '01-task-intake.json');
  assert.ok(report !== undefined);
  expectFinding((report as { findings: Finding[] }).findings, 'json');
});

test('structure: a node missing its type is rejected', () => {
  const findings = findingsFor('02-daily-brief.json', (wf) => {
    // Widening assignment, not a cast: Partial makes `type` optional so `delete` is legal.
    const node: Partial<N8nNode> = nodeNamed(wf, 'Compose Brief');
    delete node.type;
  });
  expectFinding(findings, 'structure');
});

test('unique-node-ids: a duplicated node id is rejected', () => {
  const findings = findingsFor('02-daily-brief.json', (wf) => {
    wf.nodes[2].id = wf.nodes[1].id;
  });
  expectFinding(findings, 'unique-node-ids');
});

test('unique-node-names: a duplicated node name is rejected', () => {
  const findings = findingsFor('07-backup-report.json', (wf) => {
    nodeNamed(wf, 'Fetch Retention Status').name = 'Fetch Latest Backup';
  });
  expectFinding(findings, 'unique-node-names');
});

test('connections-resolve: a connection to a node that does not exist is rejected', () => {
  const findings = findingsFor('06-cost-monitor.json', (wf) => {
    addEdge(wf, 'Record Hard Stop', 0, 'Nonexistent Ghost Node');
  });
  const hit = expectFinding(findings, 'connections-resolve');
  assert.match(hit.message, /Nonexistent Ghost Node/);
});

test('no-orphan-nodes: a node unreachable from the trigger is rejected', () => {
  const findings = findingsFor('06-cost-monitor.json', (wf) => {
    wf.nodes.push({
      id: 'wf06-orphan',
      name: 'Orphaned Alert',
      type: 'n8n-nodes-base.noOp',
      typeVersion: 1,
      position: [900, 900],
      parameters: {},
    });
  });
  const hit = expectFinding(findings, 'no-orphan-nodes');
  assert.equal(hit.node, 'Orphaned Alert');
});

test('trigger: a second trigger node is rejected', () => {
  const findings = findingsFor('06-cost-monitor.json', (wf) => {
    wf.nodes.push({
      id: 'wf06-extra-trigger',
      name: 'Extra Schedule',
      type: 'n8n-nodes-base.scheduleTrigger',
      typeVersion: 1.2,
      position: [-1340, 700],
      parameters: { rule: { interval: [{ field: 'cronExpression', expression: '0 3 * * *' }] } },
    });
    wf.connections['Extra Schedule'] = { main: [[{ node: 'Aggregate Cost Ledger', type: 'main', index: 0 }]] };
  });
  const hit = expectFinding(findings, 'trigger');
  assert.match(hit.message, /2 triggers/);
});

test('trigger: a schedule trigger in a workflow declared as webhook-driven is rejected', () => {
  const findings = findingsFor('01-task-intake.json', (wf) => {
    const trigger = nodeNamed(wf, 'Task Intake Webhook');
    trigger.type = 'n8n-nodes-base.scheduleTrigger';
    trigger.parameters = { rule: { interval: [{ field: 'cronExpression', expression: '0 8 * * *' }] } };
  });
  const hit = expectFinding(findings, 'trigger');
  assert.match(hit.message, /does not match the declared intent "webhook"/);
});

test('schedule-timezone: a missing workflow timezone is rejected', () => {
  const findings = findingsFor('02-daily-brief.json', (wf) => {
    delete (wf.settings as Record<string, unknown>).timezone;
  });
  expectFinding(findings, 'schedule-timezone');
});

test('schedule-timezone: a schedule trigger with no cron or interval is rejected', () => {
  const findings = findingsFor('07-backup-report.json', (wf) => {
    nodeNamed(wf, 'Daily 07:30 IST').parameters = {};
  });
  const hit = expectFinding(findings, 'schedule-timezone');
  assert.match(hit.message, /neither a cron expression nor an interval/);
});

test('webhook-secret: a webhook without header authentication is rejected', () => {
  const findings = findingsFor('04-approval-manager.json', (wf) => {
    (nodeNamed(wf, 'Approval Webhook').parameters as Record<string, unknown>).authentication = 'none';
  });
  expectFinding(findings, 'webhook-secret');
});

test('webhook-secret: removing the shared-secret verifier is rejected', () => {
  const findings = findingsFor('08-emergency-stop.json', (wf) => {
    nodeNamed(wf, 'Verify Shared Secret').notes = 'plain note with no policy tag';
  });
  expectFinding(findings, 'webhook-secret');
});

test('webhook-secret: an edge that bypasses the verifier is rejected', () => {
  const findings = findingsFor('05-email-intake-draft.json', (wf) => {
    addEdge(wf, 'Email Event Webhook', 0, 'Suppress Duplicate Message');
  });
  const hit = expectFinding(findings, 'webhook-secret');
  assert.match(hit.message, /without passing a mk:secret-verify node/);
});

test('no-literal-secrets: an inline api key value is rejected', () => {
  const findings = findingsFor('01-task-intake.json', (wf) => {
    const params = nodeNamed(wf, 'Classify Intent').parameters as Record<string, unknown>;
    const headers = params.headerParameters as { parameters: Array<{ name: string; value: string }> };
    headers.parameters.push({ name: 'X-Api-Key', value: 'not-an-expression-value' });
  });
  const hit = expectFinding(findings, 'no-literal-secrets');
  assert.match(hit.message, /literal value instead of a credential reference/);
});

test('no-literal-secrets: a bot-token-shaped value anywhere is rejected', () => {
  const findings = findingsFor('02-daily-brief.json', (wf) => {
    const params = nodeNamed(wf, 'Send Daily Brief').parameters as Record<string, unknown>;
    params.chatId = BOT_TOKEN_SHAPED;
  });
  const hit = expectFinding(findings, 'no-literal-secrets');
  assert.match(hit.message, /telegram-bot-token/);
});

test('prohibited-providers: a prohibited provider endpoint is a P0 failure', () => {
  const findings = findingsFor('01-task-intake.json', (wf) => {
    (nodeNamed(wf, 'Classify Intent').parameters as Record<string, unknown>).url = PROHIBITED_HOST;
  });
  const hit = expectFinding(findings, 'prohibited-providers');
  assert.equal(hit.severity, 'P0');
});

test('model-aliases: a raw provider model id instead of an alias is rejected', () => {
  const findings = findingsFor('05-email-intake-draft.json', (wf) => {
    const params = nodeNamed(wf, 'Classify Email').parameters as Record<string, unknown>;
    params.jsonBody = String(params.jsonBody).replace('"mk-routine"', '"' + RAW_MODEL_ID + '"');
  });
  const hit = expectFinding(findings, 'model-aliases');
  assert.match(hit.message, /is not one of MODEL_ALIASES/);
});

test('model-aliases: a model call that skips the gateway is rejected', () => {
  const findings = findingsFor('05-email-intake-draft.json', (wf) => {
    (nodeNamed(wf, 'Draft Reply').parameters as Record<string, unknown>).url = ALLOWED_PROVIDER_DIRECT_HOST;
  });
  const hit = expectFinding(findings, 'model-aliases');
  assert.match(hit.message, /instead of the LiteLLM gateway/);
});

test('gateway-only: an allowed provider called directly is still rejected', () => {
  const findings = findingsFor('03-health-monitor.json', (wf) => {
    (nodeNamed(wf, 'Attempt Single Restart').parameters as Record<string, unknown>).url = ALLOWED_PROVIDER_DIRECT_HOST;
  });
  const hit = expectFinding(findings, 'gateway-only');
  assert.match(hit.message, /api\.deepseek\.com/);
});

test('approval-gate: an email send with no approval gate at all is rejected', () => {
  const findings = findingsFor('05-email-intake-draft.json', (wf) => {
    nodeNamed(wf, 'Approval Gate').notes = 'gate tag removed';
  });
  const hit = expectFinding(findings, 'approval-gate');
  assert.equal(hit.node, 'Send Approved Reply');
  assert.match(hit.message, /no node tagged mk:approval-gate/);
});

test('approval-gate: an edge that routes around the gate to the send node is rejected', () => {
  const findings = findingsFor('05-email-intake-draft.json', (wf) => {
    addEdge(wf, 'Route Email Action', 1, 'Send Approved Reply');
  });
  const hit = expectFinding(findings, 'approval-gate');
  assert.equal(hit.node, 'Send Approved Reply');
  assert.match(hit.message, /reachable from a trigger without passing an mk:approval-gate node/);
});

test('approval-gate: a newly added send node outside the gated branch is rejected', () => {
  const findings = findingsFor('05-email-intake-draft.json', (wf) => {
    wf.nodes.push({
      id: 'wf05-leak',
      name: 'Send Draft Immediately',
      type: 'n8n-nodes-base.emailSend',
      typeVersion: 2.1,
      position: [200, -200],
      parameters: {
        fromEmail: '={{ $env.EMAIL_FROM_ADDRESS }}',
        toEmail: '={{ $json.to }}',
        subject: '={{ $json.subject }}',
        emailFormat: 'text',
        text: '={{ $json.draft }}',
        options: {},
      },
      credentials: { smtp: { id: 'mk-smtp', name: 'MK Outbound SMTP' } },
    });
    addEdge(wf, 'Draft Reply', 0, 'Send Draft Immediately');
  });
  const hit = expectFinding(findings, 'approval-gate');
  assert.equal(hit.node, 'Send Draft Immediately');
});

test('idempotency-guard: removing the guard from the intake workflow is rejected', () => {
  const findings = findingsFor('01-task-intake.json', (wf) => {
    nodeNamed(wf, 'Idempotency Guard').notes = 'guard tag removed';
  });
  const hit = expectFinding(findings, 'idempotency-guard');
  assert.match(hit.message, /has no node tagged mk:idempotency-guard/);
});

test('idempotency-guard: an edge that writes before the guard is rejected', () => {
  const findings = findingsFor('01-task-intake.json', (wf) => {
    addEdge(wf, 'Envelope Valid?', 0, 'Insert Task Record');
  });
  const hit = expectFinding(findings, 'idempotency-guard');
  assert.equal(hit.node, 'Insert Task Record');
  assert.match(hit.message, /a replayed event would repeat this side effect/);
});

test('idempotency-guard: duplicate suppression missing from the email workflow is rejected', () => {
  const findings = findingsFor('05-email-intake-draft.json', (wf) => {
    nodeNamed(wf, 'Suppress Duplicate Message').notes = 'no tag';
  });
  expectFinding(findings, 'idempotency-guard');
});

test('contract-literals: drifting from the frozen APPROVAL_TTL_SECONDS is rejected', () => {
  const findings = findingsFor('04-approval-manager.json', (wf) => {
    const params = nodeNamed(wf, 'Hash Canonical Payload').parameters as Record<string, unknown>;
    params.jsCode = String(params.jsCode).replace('APPROVAL_TTL_SECONDS = 900', 'APPROVAL_TTL_SECONDS = 3600');
  });
  const hit = expectFinding(findings, 'contract-literals');
  assert.match(hit.message, /APPROVAL_TTL_SECONDS = 900/);
});

test('contract-literals: drifting from the frozen budget hard stop is rejected', () => {
  const findings = findingsFor('06-cost-monitor.json', (wf) => {
    const params = nodeNamed(wf, 'Evaluate Budget Thresholds').parameters as Record<string, unknown>;
    params.jsCode = String(params.jsCode).replace('MONTHLY_HARD_STOP_USD = 15', 'MONTHLY_HARD_STOP_USD = 500');
  });
  const hit = expectFinding(findings, 'contract-literals');
  assert.match(hit.message, /MONTHLY_HARD_STOP_USD = 15/);
});

test('execution-retention: persisting execution data in the token-minting workflow is rejected', () => {
  const findings = findingsFor('04-approval-manager.json', (wf) => {
    (wf.settings as Record<string, unknown>).saveDataSuccessExecution = 'all';
  });
  const hit = expectFinding(findings, 'execution-retention');
  assert.match(hit.message, /saveDataSuccessExecution/);
});

test('no-pinned-data: pinned sample data is reported', () => {
  const findings = findingsFor('01-task-intake.json', (wf) => {
    wf.pinData = { 'Task Intake Webhook': [{ json: { body: { id: 'pinned' } } }] };
  });
  const hit = expectFinding(findings, 'no-pinned-data');
  assert.equal(hit.severity, 'P1');
});

// ---------------------------------------------------------------------------
// Meta — the validator must be provably able to fail
// ---------------------------------------------------------------------------

test('every declared check was exercised by a negative fixture', () => {
  const missing = CHECKS.map((c) => c.name).filter((name) => !exercised.has(name));
  assert.deepEqual(missing, [], 'checks with no failing fixture: ' + missing.join(', '));
  assert.ok(exercised.has('structure'), 'structure check has no failing fixture');
  assert.ok(exercised.has('json'), 'invalid JSON has no failing fixture');
  assert.equal(TOTAL_CHECK_COUNT, CHECKS.length + 1);
});
