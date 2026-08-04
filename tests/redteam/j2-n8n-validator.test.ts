/**
 * TEAM J — J1/J2: does the n8n validator ACTUALLY FAIL?
 *
 * The QA Director's rejection rule #3: "A test that cannot fail proves nothing —
 * every validator must be shown catching a planted violation."
 *
 * Team F's validator reports the shipped workflows as clean. That is only evidence
 * if the validator can also detect a violation. This file takes each real workflow,
 * plants a specific violation in an in-memory copy, and asserts the corresponding
 * check fires. Nothing on disk is modified.
 *
 * If any planted violation goes UNDETECTED, the corresponding "clean" claim is
 * unsupported and that is a Team J finding.
 */

import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  CHECKS,
  TOTAL_CHECK_COUNT,
  WORKFLOW_DIR,
  WORKFLOW_SPECS,
  validateAll,
  validateWorkflow,
} from '../../automation/n8n/validate-workflows.ts';
import type { WorkflowSpec } from '../../automation/n8n/workflow-specs.ts';
import type { Finding } from '../../automation/n8n/workflow-specs.ts';

// ---------------------------------------------------------------------------
// Helpers: load and deep-clone a real workflow so plants never touch disk.
// ---------------------------------------------------------------------------

interface MutableWorkflow {
  name?: unknown;
  nodes?: unknown;
  connections?: unknown;
  settings?: unknown;
  pinData?: unknown;
  [key: string]: unknown;
}

function loadWorkflow(file: string): MutableWorkflow {
  const text = readFileSync(path.join(WORKFLOW_DIR, file), 'utf8');
  return JSON.parse(text) as MutableWorkflow;
}

function specFor(file: string): WorkflowSpec {
  const spec = WORKFLOW_SPECS.find((s) => s.file === file);
  if (spec === undefined) throw new Error(`no WORKFLOW_SPEC for ${file}`);
  return spec;
}

function checkNames(findings: readonly Finding[]): string[] {
  return [...new Set(findings.map((f) => f.check))].sort();
}

/** Asserts that mutating a real workflow makes a NAMED check fire. */
function assertPlantCaught(
  file: string,
  expectedCheck: string,
  label: string,
  plant: (wf: MutableWorkflow) => void,
): void {
  const spec = specFor(file);

  const pristine = loadWorkflow(file);
  const before = validateWorkflow(pristine, spec);
  assert.deepEqual(
    before,
    [],
    `${file} is not clean BEFORE planting, so this test cannot attribute the finding: ${JSON.stringify(before)}`,
  );

  const mutated = loadWorkflow(file);
  plant(mutated);
  const after = validateWorkflow(mutated, spec);

  assert.ok(
    after.length > 0,
    `PLANTED VIOLATION WENT UNDETECTED in ${file} (${label}) — the validator cannot fail on this`,
  );
  assert.ok(
    after.some((f) => f.check === expectedCheck),
    `${file} (${label}): expected check "${expectedCheck}" to fire, got ${JSON.stringify(checkNames(after))}`,
  );
}

const firstWebhookWorkflow = WORKFLOW_SPECS.find((s) => s.triggerKind === 'webhook')?.file ?? '';
const firstScheduleWorkflow = WORKFLOW_SPECS.find((s) => s.triggerKind === 'schedule')?.file ?? '';

function nodesOf(wf: MutableWorkflow): Record<string, unknown>[] {
  assert.ok(Array.isArray(wf.nodes), 'workflow has no nodes array');
  return wf.nodes as Record<string, unknown>[];
}

// ---------------------------------------------------------------------------
// Baseline: the shipped workflows really are clean, and the spec set is complete.
// ---------------------------------------------------------------------------

test('J2: every workflow JSON on disk is declared in WORKFLOW_SPECS and vice versa', () => {
  const onDisk = readdirSync(WORKFLOW_DIR)
    .filter((f) => f.endsWith('.json'))
    .sort();
  const declared = WORKFLOW_SPECS.map((s) => s.file).sort();
  assert.deepEqual(
    onDisk,
    declared,
    'the workflow directory and WORKFLOW_SPECS disagree — an undeclared workflow would go unvalidated',
  );
});

test('J2: the shipped workflows validate clean (independently re-run by Team J)', () => {
  const result = validateAll();
  assert.deepEqual(result.errors, [], `validateAll reported errors: ${result.errors.join('; ')}`);
  const dirty = result.reports.filter((r) => r.findings.length > 0);
  assert.deepEqual(
    dirty.map((r) => ({ file: r.file, findings: r.findings })),
    [],
    'workflows that Team F reported clean are not clean',
  );
  assert.equal(result.ok, true);
});

test('J2: the validator runs a non-trivial number of checks, and each has a distinct name', () => {
  assert.ok(CHECKS.length >= 10, `only ${CHECKS.length} checks exist; that is too few to be meaningful`);
  const names = CHECKS.map((c) => c.name);
  assert.equal(new Set(names).size, names.length, 'two checks share a name');
  assert.equal(TOTAL_CHECK_COUNT, CHECKS.length + 1);
});

// ---------------------------------------------------------------------------
// Structural plants.
// ---------------------------------------------------------------------------

test('J2 PLANT: a non-object workflow is rejected', () => {
  const spec = specFor(WORKFLOW_SPECS[0].file);
  for (const bogus of [null, 42, 'a string', [], true]) {
    const findings = validateWorkflow(bogus, spec);
    assert.ok(findings.length > 0, `the validator accepted ${JSON.stringify(bogus)} as a workflow`);
  }
});

test('J2 PLANT: a workflow with no nodes array is rejected', () => {
  const spec = specFor(WORKFLOW_SPECS[0].file);
  assert.ok(validateWorkflow({ name: 'x', connections: {} }, spec).length > 0);
});

test('J2 PLANT: a duplicated node id is caught', () => {
  assertPlantCaught(WORKFLOW_SPECS[0].file, 'unique-node-ids', 'duplicate node id', (wf) => {
    const nodes = nodesOf(wf);
    assert.ok(nodes.length >= 2, 'need two nodes to duplicate an id');
    nodes[1].id = nodes[0].id;
  });
});

test('J2 PLANT: a duplicated node name is caught', () => {
  assertPlantCaught(WORKFLOW_SPECS[0].file, 'unique-node-names', 'duplicate node name', (wf) => {
    const nodes = nodesOf(wf);
    assert.ok(nodes.length >= 2);
    nodes[1].name = nodes[0].name;
  });
});

test('J2 PLANT: a connection to a node that does not exist is caught', () => {
  assertPlantCaught(WORKFLOW_SPECS[0].file, 'connections-resolve', 'dangling connection', (wf) => {
    const connections = wf.connections as Record<string, unknown>;
    const firstKey = Object.keys(connections)[0];
    assert.ok(firstKey !== undefined, 'workflow has no connections to corrupt');
    connections[firstKey] = {
      main: [[{ node: 'This Node Does Not Exist', type: 'main', index: 0 }]],
    };
  });
});

test('J2 PLANT: an orphan node is caught', () => {
  assertPlantCaught(WORKFLOW_SPECS[0].file, 'no-orphan-nodes', 'orphan node', (wf) => {
    nodesOf(wf).push({
      id: 'j2-orphan-node',
      name: 'J2 Orphan',
      type: 'n8n-nodes-base.noOp',
      typeVersion: 1,
      position: [0, 0],
      parameters: {},
    });
  });
});

test('J2 PLANT: pinned test data left in a workflow is caught', () => {
  assertPlantCaught(WORKFLOW_SPECS[0].file, 'no-pinned-data', 'pinned data', (wf) => {
    wf.pinData = { 'Some Node': [{ json: { faked: true } }] };
  });
});

// ---------------------------------------------------------------------------
// Policy plants — the ones that matter for the P0 model policy.
// ---------------------------------------------------------------------------

test('J2 PLANT: a prohibited (western) provider anywhere in a workflow is caught', () => {
  // tests/redteam is exempt from the prohibited-provider file scan, so naming the
  // banned vendors in this adversarial fixture is legal.
  const plants: readonly { readonly label: string; readonly value: string }[] = Object.freeze([
    { label: 'openai hostname', value: 'https://api.openai.com/v1/chat/completions' },
    { label: 'anthropic hostname', value: 'https://api.anthropic.com/v1/messages' },
    { label: 'model family gpt-4', value: 'gpt-4o' },
    { label: 'model family claude', value: 'claude-3-opus' },
    { label: 'gemini', value: 'gemini-1.5-pro' },
    { label: 'azure openai', value: 'azure_openai' },
    { label: 'bedrock', value: 'bedrock' },
  ]);

  for (const plant of plants) {
    assertPlantCaught(
      WORKFLOW_SPECS[0].file,
      'prohibited-providers',
      `prohibited provider: ${plant.label}`,
      (wf) => {
        const nodes = nodesOf(wf);
        const target = nodes[nodes.length - 1];
        const parameters = (target.parameters ?? {}) as Record<string, unknown>;
        parameters.j2PlantedProvider = plant.value;
        target.parameters = parameters;
      },
    );
  }
});

test('J2 PLANT: a raw model id instead of an approved alias is caught', () => {
  assertPlantCaught(WORKFLOW_SPECS[0].file, 'model-aliases', 'raw model id', (wf) => {
    const nodes = nodesOf(wf);
    const target = nodes[nodes.length - 1];
    const parameters = (target.parameters ?? {}) as Record<string, unknown>;
    parameters.model = 'deepseek-v4-pro';
    parameters.url = 'http://litellm:4000/v1/chat/completions';
    target.parameters = parameters;
  });
});

test('J2 PLANT: calling a provider host directly, bypassing the gateway, is caught', () => {
  assertPlantCaught(WORKFLOW_SPECS[0].file, 'gateway-only', 'direct provider hostname', (wf) => {
    const nodes = nodesOf(wf);
    const target = nodes[nodes.length - 1];
    const parameters = (target.parameters ?? {}) as Record<string, unknown>;
    parameters.url = 'https://api.deepseek.com/v1/chat/completions';
    target.parameters = parameters;
  });
});

test('J2 PLANT: a literal secret embedded in a workflow is caught', () => {
  // Composed at runtime so this file stays inside scripts/scan-secrets.ts.
  const literalKey = ['s', 'k', '-', 'J4CANARY', '0123456789abcdefghij'].join('');
  assertPlantCaught(WORKFLOW_SPECS[0].file, 'no-literal-secrets', 'literal secret', (wf) => {
    const nodes = nodesOf(wf);
    const target = nodes[nodes.length - 1];
    const parameters = (target.parameters ?? {}) as Record<string, unknown>;
    parameters.apiKey = literalKey;
    target.parameters = parameters;
  });
});

test('J2 PLANT: downgrading webhook header authentication is caught', () => {
  assert.notEqual(firstWebhookWorkflow, '', 'no webhook-triggered workflow exists');
  // Surgical plant: leave the graph completely intact and only weaken the auth
  // setting, so the finding can only be attributed to the webhook-secret check.
  assertPlantCaught(firstWebhookWorkflow, 'webhook-secret', 'authentication downgraded to none', (wf) => {
    const webhook = nodesOf(wf).find((n) => n.type === 'n8n-nodes-base.webhook');
    assert.ok(webhook !== undefined, 'no webhook node found');
    const parameters = (webhook.parameters ?? {}) as Record<string, unknown>;
    parameters.authentication = 'none';
    webhook.parameters = parameters;
  });
});

test('J2 PLANT: removing the webhook httpHeaderAuth credential reference is caught', () => {
  assert.notEqual(firstWebhookWorkflow, '', 'no webhook-triggered workflow exists');
  assertPlantCaught(firstWebhookWorkflow, 'webhook-secret', 'httpHeaderAuth credential removed', (wf) => {
    const webhook = nodesOf(wf).find((n) => n.type === 'n8n-nodes-base.webhook');
    assert.ok(webhook !== undefined, 'no webhook node found');
    delete webhook.credentials;
  });
});

test('J2 PLANT: an UNGATED side-effect node is caught by the approval-gate check', () => {
  // The precise, attributable plant: add a real side-effect node (email send)
  // wired straight off the trigger, with no mk:approval-gate anywhere upstream.
  assertPlantCaught(
    WORKFLOW_SPECS[0].file,
    'approval-gate',
    'ungated side-effect node added',
    (wf) => {
      const nodes = nodesOf(wf);
      const anchor = String(nodes[0].name);
      nodes.push({
        id: 'j2-planted-side-effect',
        name: 'J2 Planted Send Mail',
        type: 'n8n-nodes-base.emailSend',
        typeVersion: 2,
        position: [2000, 0],
        parameters: {},
      });
      const connections = wf.connections as Record<string, unknown>;
      const existing = connections[anchor] as { main?: unknown[] } | undefined;
      if (existing !== undefined && Array.isArray(existing.main) && Array.isArray(existing.main[0])) {
        (existing.main[0] as unknown[]).push({ node: 'J2 Planted Send Mail', type: 'main', index: 0 });
      } else {
        connections[anchor] = { main: [[{ node: 'J2 Planted Send Mail', type: 'main', index: 0 }]] };
      }
    },
  );
});

test('J2 EVIDENCE STRENGTH: only one shipped workflow actually exercises the approval gate', () => {
  // Not a defect — an honest scoping note for the evidence index. The approval-gate
  // check is only meaningful for workflows containing a side-effect node. If that
  // count is 1, then "approval-gate ordering validated across 8 workflows" is a
  // stronger claim than the corpus supports: seven of the eight are vacuously clean
  // on this check. Recorded here so the number cannot be quietly overstated.
  const withSideEffects: string[] = [];
  for (const spec of WORKFLOW_SPECS) {
    const wf = loadWorkflow(spec.file);
    const hasSideEffect = nodesOf(wf).some((n) =>
      [
        'n8n-nodes-base.emailSend',
        'n8n-nodes-base.gmail',
        'n8n-nodes-base.microsoftOutlook',
        'n8n-nodes-base.executeCommand',
        'n8n-nodes-base.ssh',
        'n8n-nodes-base.ftp',
        'n8n-nodes-base.awsS3',
        'n8n-nodes-base.github',
      ].includes(String(n.type)),
    );
    if (hasSideEffect) withSideEffects.push(spec.file);
  }

  assert.ok(
    withSideEffects.length >= 1,
    'NO shipped workflow contains a side-effect node, so the approval-gate check is entirely vacuous on this corpus',
  );
  // Pinned so a future change to the corpus surfaces in this test rather than silently.
  assert.deepEqual(
    withSideEffects,
    ['05-email-intake-draft.json'],
    'the set of workflows exercising the approval gate changed; update the evidence note',
  );
});

test('J2 PLANT: removing the idempotency guard is caught where the spec requires one', () => {
  const specs = WORKFLOW_SPECS.filter((s) => s.requiresIdempotencyGuard);
  assert.ok(specs.length > 0, 'no workflow declares requiresIdempotencyGuard');

  for (const spec of specs) {
    const pristine = loadWorkflow(spec.file);
    assert.deepEqual(validateWorkflow(pristine, spec), [], `${spec.file} is not clean before planting`);

    const mutated = loadWorkflow(spec.file);
    mutated.nodes = nodesOf(mutated).filter(
      (n) => !/idempotency/i.test(`${String(n.name)} ${JSON.stringify(n.parameters ?? {})}`),
    );
    const findings = validateWorkflow(mutated, spec);
    assert.ok(
      findings.length > 0,
      `removing the idempotency guard from ${spec.file} produced NO finding — replay protection is unenforced`,
    );
  }
});

test('J2 PLANT: dropping a required contract literal is caught', () => {
  const specs = WORKFLOW_SPECS.filter((s) => s.requiredContractLiterals.length > 0);
  assert.ok(specs.length > 0, 'no workflow declares required contract literals');

  for (const spec of specs) {
    const literal = spec.requiredContractLiterals[0];
    const mutated = JSON.parse(
      readFileSync(path.join(WORKFLOW_DIR, spec.file), 'utf8').split(literal).join('J2_REMOVED'),
    ) as MutableWorkflow;

    const findings = validateWorkflow(mutated, spec);
    assert.ok(
      findings.some((f) => f.check === 'contract-literals'),
      `removing the required literal "${literal}" from ${spec.file} did not fire contract-literals; got ${JSON.stringify(checkNames(findings))}`,
    );
  }
});

test('J2 PLANT: the wrong trigger kind is caught', () => {
  assert.notEqual(firstScheduleWorkflow, '', 'no schedule-triggered workflow exists');
  assertPlantCaught(firstScheduleWorkflow, 'trigger', 'schedule trigger swapped for a webhook', (wf) => {
    const nodes = nodesOf(wf);
    const trigger = nodes.find((n) => /schedule|cron|interval/i.test(String(n.type)));
    assert.ok(trigger !== undefined, 'no schedule trigger node found to swap');
    trigger.type = 'n8n-nodes-base.webhook';
    trigger.parameters = { path: 'j2-planted', httpMethod: 'POST' };
  });
});

test('J2 PLANT: a schedule workflow without an explicit IST timezone is caught', () => {
  const specs = WORKFLOW_SPECS.filter((s) => s.triggerKind === 'schedule');
  assert.ok(specs.length > 0, 'no schedule workflow exists');

  let exercised = false;
  for (const spec of specs) {
    const pristine = loadWorkflow(spec.file);
    if (validateWorkflow(pristine, spec).length !== 0) continue;

    const mutated = loadWorkflow(spec.file);
    const settings = (mutated.settings ?? {}) as Record<string, unknown>;
    delete settings.timezone;
    mutated.settings = settings;
    for (const node of nodesOf(mutated)) {
      const parameters = (node.parameters ?? {}) as Record<string, unknown>;
      delete parameters.timezone;
      node.parameters = parameters;
    }

    const findings = validateWorkflow(mutated, spec);
    assert.ok(
      findings.some((f) => f.check === 'schedule-timezone'),
      `${spec.file} with no timezone did not fire schedule-timezone; got ${JSON.stringify(checkNames(findings))}`,
    );
    exercised = true;
    break;
  }
  assert.ok(exercised, 'no clean schedule workflow was available to test');
});

test('J2 PLANT: persisting execution data where the spec forbids it is caught', () => {
  const specs = WORKFLOW_SPECS.filter((s) => s.mustNotPersistExecutionData);
  assert.ok(specs.length > 0, 'no workflow declares mustNotPersistExecutionData');

  for (const spec of specs) {
    const mutated = loadWorkflow(spec.file);
    const settings = (mutated.settings ?? {}) as Record<string, unknown>;
    settings.saveDataSuccessExecution = 'all';
    settings.saveDataErrorExecution = 'all';
    mutated.settings = settings;

    const findings = validateWorkflow(mutated, spec);
    assert.ok(
      findings.some((f) => f.check === 'execution-retention'),
      `${spec.file} persisting execution data did not fire execution-retention; got ${JSON.stringify(checkNames(findings))}`,
    );
  }
});

// ---------------------------------------------------------------------------
// Meta: every declared check must be demonstrably able to fire.
// ---------------------------------------------------------------------------

test('J2: no check is dead code — each one fires on at least one planted workflow', () => {
  // Builds a corpus of deliberately broken workflows and records which checks fire.
  // A check that never fires on ANY of them is either unreachable or vacuous, and
  // its "clean" verdict on the real workflows means nothing.
  const fired = new Set<string>();

  for (const spec of WORKFLOW_SPECS) {
    const mutations: readonly ((wf: MutableWorkflow) => void)[] = Object.freeze([
      (wf) => {
        const nodes = nodesOf(wf);
        if (nodes.length >= 2) nodes[1].id = nodes[0].id;
      },
      (wf) => {
        const nodes = nodesOf(wf);
        if (nodes.length >= 2) nodes[1].name = nodes[0].name;
      },
      (wf) => {
        const connections = wf.connections as Record<string, unknown>;
        const key = Object.keys(connections)[0];
        if (key !== undefined) {
          connections[key] = { main: [[{ node: 'nope', type: 'main', index: 0 }]] };
        }
      },
      (wf) => {
        nodesOf(wf).push({
          id: 'j2-orphan',
          name: 'J2 Orphan',
          type: 'n8n-nodes-base.noOp',
          typeVersion: 1,
          position: [0, 0],
          parameters: {},
        });
      },
      (wf) => {
        wf.pinData = { X: [{ json: {} }] };
      },
      (wf) => {
        const nodes = nodesOf(wf);
        const target = nodes[nodes.length - 1];
        const parameters = (target.parameters ?? {}) as Record<string, unknown>;
        parameters.planted = 'https://api.openai.com/v1';
        parameters.model = 'gpt-4o';
        target.parameters = parameters;
      },
      (wf) => {
        const nodes = nodesOf(wf);
        const target = nodes[nodes.length - 1];
        const parameters = (target.parameters ?? {}) as Record<string, unknown>;
        parameters.url = 'https://api.deepseek.com/v1/chat/completions';
        parameters.model = 'deepseek-v4-pro';
        target.parameters = parameters;
      },
      (wf) => {
        const nodes = nodesOf(wf);
        const target = nodes[nodes.length - 1];
        const parameters = (target.parameters ?? {}) as Record<string, unknown>;
        parameters.apiKey = ['s', 'k', '-', 'J4CANARY', '0123456789abcdefghij'].join('');
        target.parameters = parameters;
      },
      (wf) => {
        wf.nodes = nodesOf(wf).filter(
          (n) =>
            !/secret|auth|verify|approval|idempotency/i.test(
              `${String(n.name)} ${JSON.stringify(n.parameters ?? {})}`,
            ),
        );
      },
      (wf) => {
        const settings = (wf.settings ?? {}) as Record<string, unknown>;
        delete settings.timezone;
        settings.saveDataSuccessExecution = 'all';
        settings.saveDataErrorExecution = 'all';
        wf.settings = settings;
        for (const node of nodesOf(wf)) {
          const parameters = (node.parameters ?? {}) as Record<string, unknown>;
          delete parameters.timezone;
          node.parameters = parameters;
        }
      },
      (wf) => {
        const nodes = nodesOf(wf);
        const trigger = nodes.find((n) => /schedule|cron|interval|webhook/i.test(String(n.type)));
        if (trigger !== undefined) {
          trigger.type = /webhook/i.test(String(trigger.type))
            ? 'n8n-nodes-base.scheduleTrigger'
            : 'n8n-nodes-base.webhook';
        }
      },
      (wf) => {
        const webhook = nodesOf(wf).find((n) => n.type === 'n8n-nodes-base.webhook');
        if (webhook !== undefined) {
          const parameters = (webhook.parameters ?? {}) as Record<string, unknown>;
          parameters.authentication = 'none';
          webhook.parameters = parameters;
          delete webhook.credentials;
        }
      },
      // Plant an UNGATED side-effect node. Only 1 of the 8 shipped workflows
      // contains a side-effect node at all, so without this mutation the
      // approval-gate check has nothing to guard and never fires.
      (wf) => {
        const nodes = nodesOf(wf);
        const anchor = String(nodes[0].name);
        nodes.push({
          id: 'j2-planted-side-effect',
          name: 'J2 Planted Send Mail',
          type: 'n8n-nodes-base.emailSend',
          typeVersion: 2,
          position: [2000, 0],
          parameters: {},
        });
        const connections = wf.connections as Record<string, unknown>;
        const existing = connections[anchor] as { main?: unknown[] } | undefined;
        if (existing !== undefined && Array.isArray(existing.main) && Array.isArray(existing.main[0])) {
          (existing.main[0] as unknown[]).push({
            node: 'J2 Planted Send Mail',
            type: 'main',
            index: 0,
          });
        } else {
          connections[anchor] = {
            main: [[{ node: 'J2 Planted Send Mail', type: 'main', index: 0 }]],
          };
        }
      },
    ]);

    for (const mutate of mutations) {
      const wf = loadWorkflow(spec.file);
      try {
        mutate(wf);
      } catch {
        continue;
      }
      for (const f of validateWorkflow(wf, spec)) fired.add(f.check);
    }

    // Contract literals: strip the first required literal textually.
    if (spec.requiredContractLiterals.length > 0) {
      const stripped = JSON.parse(
        readFileSync(path.join(WORKFLOW_DIR, spec.file), 'utf8')
          .split(spec.requiredContractLiterals[0])
          .join('J2_REMOVED'),
      ) as MutableWorkflow;
      for (const f of validateWorkflow(stripped, spec)) fired.add(f.check);
    }
  }

  const never = CHECKS.map((c) => c.name).filter((name) => !fired.has(name));
  assert.deepEqual(
    never,
    [],
    `these checks NEVER fired on any planted violation and may be dead code: ${never.join(', ')}`,
  );
});
