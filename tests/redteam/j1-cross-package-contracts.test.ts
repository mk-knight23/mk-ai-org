/**
 * TEAM J — J1/J2 CROSS-PACKAGE CONTRACT AGREEMENT.
 *
 * This is the file no implementation team could have written, because every
 * assertion spans a boundary that no single team owns. Team E owns the router but
 * not MODEL_ALIASES; Team D owns the alias table but not the router; Team C owns the
 * state machine but not the Telegram layer that drives it.
 *
 * Everything here is DERIVED from the frozen contracts rather than hand-listed, so
 * the tests stay honest as the tables evolve: adding a state, an alias, an approval
 * action or a worker automatically widens the assertion instead of silently
 * escaping it.
 */

import { Buffer } from 'node:buffer';
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  APPROVAL_REQUIRED_INTENTS,
  INTENTS,
  LEGAL_TRANSITIONS,
  RISK_LEVELS,
  TASK_STATES,
  TERMINAL_STATES,
  WORKERS,
  isLegalTransition,
} from '../../packages/contracts/task.ts';
import type { Intent, TaskState } from '../../packages/contracts/task.ts';
import {
  ACTIONS_REQUIRING_APPROVAL,
  APPROVAL_STATES,
} from '../../packages/contracts/approval.ts';
import {
  ALLOWED_PROVIDERS,
  MODEL_ALIASES,
  PROHIBITED_PROVIDER_PATTERNS,
  findProhibitedMatches,
  isAllowedProvider,
} from '../../packages/contracts/models.ts';
import { EVENT_TYPES } from '../../packages/contracts/events.ts';

import {
  ACTION_RULES,
  INTENT_RISK_FLOOR,
  INTENT_ROUTING,
  INTENT_RULES,
  RISK_ORDER,
  SIMPLE_COMMAND_INTENT,
} from '../../packages/telegram/router-tables.ts';
import { route, routeCommand } from '../../packages/telegram/router.ts';
import {
  ALL_COMMANDS,
  COMMAND_SPECS,
  GOAL_COMMANDS,
  ID_COMMANDS,
  SIMPLE_COMMANDS,
  parseCommand,
} from '../../packages/telegram/command-parser.ts';
import {
  APPROVAL_DECISIONS,
  TELEGRAM_CALLBACK_DATA_MAX_BYTES,
  TOKEN_TEXT_LENGTH,
  buildCallbackData,
  parseCallbackData,
} from '../../packages/telegram/approval-card.ts';
import {
  APPROVAL_TOKEN_CHARS,
  APPROVAL_TOKEN_MAX_BYTES,
  isWellFormedApprovalToken,
  mintApprovalToken,
} from '../../packages/core/approval-service.ts';
import { TOKEN_BYTES } from '../../packages/contracts/approval.ts';
import { CONTROL_KINDS, REPORT_KINDS } from '../../packages/telegram/dispatcher.ts';

import { ALIAS_MODEL_CHAINS, ALIAS_ROUTES, chainFor } from '../../packages/gateway/alias-routes.ts';
import {
  PROVIDER_MODELS,
  assertRegistryIntegrity,
  findModel,
} from '../../packages/gateway/provider-registry.ts';

import { TaskService } from '../../packages/core/task-service.ts';
import { createHarness, taskInput } from '../../packages/core/test-support.ts';

// ---------------------------------------------------------------------------
// The state machine, driven entirely FROM the contract.
// ---------------------------------------------------------------------------

test('J1: LEGAL_TRANSITIONS covers every declared state, with no undeclared state anywhere', () => {
  const declared = new Set<string>(TASK_STATES);
  const tableKeys = Object.keys(LEGAL_TRANSITIONS);

  assert.deepEqual(
    [...tableKeys].sort(),
    [...declared].sort(),
    'LEGAL_TRANSITIONS keys and TASK_STATES disagree',
  );

  for (const [from, targets] of Object.entries(LEGAL_TRANSITIONS)) {
    for (const to of targets) {
      assert.ok(declared.has(to), `LEGAL_TRANSITIONS[${from}] targets undeclared state "${to}"`);
    }
  }
});

test('J1: the state machine REJECTS every transition absent from LEGAL_TRANSITIONS', () => {
  // Exhaustive over the full |states| x |states| matrix, derived from the contract.
  // This cannot go stale: a new state expands the matrix automatically.
  let legal = 0;
  let illegal = 0;

  for (const from of TASK_STATES) {
    const allowed = new Set<string>(LEGAL_TRANSITIONS[from]);
    for (const to of TASK_STATES) {
      const expected = allowed.has(to);
      assert.equal(
        isLegalTransition(from, to),
        expected,
        `isLegalTransition("${from}","${to}") disagrees with LEGAL_TRANSITIONS`,
      );
      if (expected) legal += 1;
      else illegal += 1;
    }
  }

  assert.ok(legal > 0, 'no legal transition exists — the table is empty');
  assert.ok(illegal > 0, 'every transition is legal — the table permits everything');
});

test('J1: the SERVICE refuses every illegal transition, matrix-driven from the contract', async () => {
  // Not just the pure predicate: the real service, against the real schema.
  const h = await createHarness();
  try {
    const tasks = new TaskService({ client: h.client, clock: h.clock, ids: h.ids });
    let refused = 0;

    for (const from of TASK_STATES) {
      const allowed = new Set<string>(LEGAL_TRANSITIONS[from]);
      for (const to of TASK_STATES) {
        if (allowed.has(to)) continue;

        const task = await tasks.createTask(
          taskInput({ idempotency_key: `illegal:${from}->${to}` }) as never,
        );
        // Assert the illegal edge is refused using expectedFrom, so no real state
        // walk is needed to reach an arbitrary `from`.
        // NOTE: assert.rejects, not assert.throws — the service is async now, so a
        // synchronous throws() assertion would never see the rejection.
        await assert.rejects(
          tasks.transition(task.id, to, { actor: 'j1', expectedFrom: from }),
          (error: unknown) => error instanceof Error,
          `the service ACCEPTED the illegal transition ${from} -> ${to}`,
        );
        refused += 1;
      }
    }
    assert.ok(refused > 0);
  } finally {
    await h.dispose();
  }
});

test('J1: terminal states are genuinely terminal — no outgoing edge at all', () => {
  for (const state of TERMINAL_STATES) {
    assert.deepEqual(
      [...LEGAL_TRANSITIONS[state]],
      [],
      `terminal state "${state}" has outgoing transitions`,
    );
    for (const to of TASK_STATES) {
      assert.equal(isLegalTransition(state, to), false, `${state} -> ${to} is permitted`);
    }
  }
});

test('J1: every non-terminal state can still reach a terminal or resolved state', () => {
  // Guards against a state that traps a task forever with no operator exit.
  const resolved = new Set<TaskState>(['cancelled', 'rolled_back', 'completed', 'quarantined']);

  for (const start of TASK_STATES) {
    if (resolved.has(start)) continue;
    const seen = new Set<TaskState>([start]);
    const queue: TaskState[] = [start];
    let escaped = false;

    while (queue.length > 0) {
      const current = queue.shift() as TaskState;
      if (current !== start && resolved.has(current)) {
        escaped = true;
        break;
      }
      for (const next of LEGAL_TRANSITIONS[current]) {
        if (seen.has(next)) continue;
        seen.add(next);
        queue.push(next);
      }
    }
    assert.ok(escaped, `state "${start}" cannot reach any resolved state — tasks would be trapped`);
  }
});

test('J1: no state transitions to itself', () => {
  for (const state of TASK_STATES) {
    assert.equal(
      isLegalTransition(state, state),
      false,
      `"${state}" may transition to itself, which would make iteration counting meaningless`,
    );
  }
});

// ---------------------------------------------------------------------------
// Router <-> contracts. Team E's tables must not name anything Team D/C does not have.
// ---------------------------------------------------------------------------

test('J2: every model alias the router can select exists in MODEL_ALIASES', () => {
  const declared = new Set<string>(MODEL_ALIASES);
  for (const [intent, routing] of Object.entries(INTENT_ROUTING)) {
    if (routing.model_alias === null) continue;
    assert.ok(
      declared.has(routing.model_alias),
      `INTENT_ROUTING[${intent}] selects alias "${routing.model_alias}", which is not in MODEL_ALIASES`,
    );
  }
});

test('J2: every worker the router can select exists in WORKERS', () => {
  const declared = new Set<string>(WORKERS);
  for (const [intent, routing] of Object.entries(INTENT_ROUTING)) {
    assert.ok(
      declared.has(routing.worker),
      `INTENT_ROUTING[${intent}] selects worker "${routing.worker}", which is not in WORKERS`,
    );
  }
});

test('J2: INTENT_ROUTING and INTENT_RISK_FLOOR cover EVERY declared intent', () => {
  for (const intent of INTENTS) {
    assert.ok(
      Object.hasOwn(INTENT_ROUTING, intent),
      `intent "${intent}" has no INTENT_ROUTING entry — it would route nowhere`,
    );
    assert.ok(
      Object.hasOwn(INTENT_RISK_FLOOR, intent),
      `intent "${intent}" has no risk floor — it would default to the weakest gate`,
    );
  }
  // And nothing extra, which would be a dead table entry.
  const declared = new Set<string>(INTENTS);
  for (const key of Object.keys(INTENT_ROUTING)) {
    assert.ok(declared.has(key), `INTENT_ROUTING has undeclared intent "${key}"`);
  }
  for (const key of Object.keys(INTENT_RISK_FLOOR)) {
    assert.ok(declared.has(key), `INTENT_RISK_FLOOR has undeclared intent "${key}"`);
  }
});

test('J2: every intent an INTENT_RULE can produce is a declared intent', () => {
  const declared = new Set<string>(INTENTS);
  for (const rule of INTENT_RULES) {
    assert.ok(declared.has(rule.intent), `an INTENT_RULE produces undeclared intent "${rule.intent}"`);
  }
});

test('J2: every risk level the router can assign is a declared RISK_LEVEL', () => {
  const declared = new Set<string>(RISK_LEVELS);
  for (const rule of ACTION_RULES) {
    assert.ok(declared.has(rule.risk), `an ACTION_RULE assigns undeclared risk "${rule.risk}"`);
  }
  for (const [intent, risk] of Object.entries(INTENT_RISK_FLOOR)) {
    assert.ok(declared.has(risk), `INTENT_RISK_FLOOR[${intent}] is undeclared risk "${risk}"`);
  }
  assert.deepEqual([...RISK_ORDER].sort(), [...RISK_LEVELS].sort(), 'RISK_ORDER and RISK_LEVELS disagree');
});

test('J2: every approval action the Telegram layer can request exists in ACTIONS_REQUIRING_APPROVAL', () => {
  const declared = new Set<string>(ACTIONS_REQUIRING_APPROVAL);
  for (const rule of ACTION_RULES) {
    assert.ok(
      declared.has(rule.action),
      `an ACTION_RULE requests approval action "${rule.action}", which is not in ACTIONS_REQUIRING_APPROVAL`,
    );
  }
});

test('J2: every intent in APPROVAL_REQUIRED_INTENTS is a declared intent and is actually gated', () => {
  const declared = new Set<string>(INTENTS);
  for (const intent of APPROVAL_REQUIRED_INTENTS) {
    assert.ok(declared.has(intent), `APPROVAL_REQUIRED_INTENTS names undeclared intent "${intent}"`);
  }
  // Behavioural: the gate is really applied by the router for each such intent.
  for (const intent of APPROVAL_REQUIRED_INTENTS) {
    if (!(GOAL_COMMANDS as readonly string[]).includes(intent)) continue;
    const decision = route(`/${intent} do the ordinary thing for a client`).decision;
    assert.equal(
      decision.requires_approval,
      true,
      `intent "${intent}" is in APPROVAL_REQUIRED_INTENTS but the router did not gate it`,
    );
  }
});

test('J2: SIMPLE_COMMAND_INTENT covers every simple command and names only declared intents', () => {
  const declaredIntents = new Set<string>(INTENTS);
  for (const command of SIMPLE_COMMANDS) {
    const intent = SIMPLE_COMMAND_INTENT[command];
    assert.notEqual(intent, undefined, `simple command "/${command}" has no intent mapping`);
    assert.ok(
      declaredIntents.has(intent as string),
      `"/${command}" maps to undeclared intent "${String(intent)}"`,
    );
  }
  for (const key of Object.keys(SIMPLE_COMMAND_INTENT)) {
    assert.ok(
      (SIMPLE_COMMANDS as readonly string[]).includes(key),
      `SIMPLE_COMMAND_INTENT has entry "${key}" that is not a simple command`,
    );
  }
});

// ---------------------------------------------------------------------------
// Command surface <-> dispatcher surface.
// ---------------------------------------------------------------------------

test('J2: COMMAND_SPECS and the parser command lists describe the SAME surface', () => {
  const specNames = COMMAND_SPECS.map((s) => s.name).sort();
  assert.deepEqual(
    specNames,
    [...ALL_COMMANDS].sort(),
    'the operator-facing command matrix and the parser disagree about which commands exist',
  );
  // No duplicate spec rows.
  assert.equal(new Set(specNames).size, specNames.length, 'COMMAND_SPECS lists a command twice');
});

test('J2: every COMMAND_SPEC kind matches how the parser actually classifies that command', () => {
  for (const spec of COMMAND_SPECS) {
    const expectedKind = (SIMPLE_COMMANDS as readonly string[]).includes(spec.name)
      ? 'simple'
      : (GOAL_COMMANDS as readonly string[]).includes(spec.name)
        ? 'goal'
        : (ID_COMMANDS as readonly string[]).includes(spec.name)
          ? 'id'
          : 'reject';
    assert.equal(
      spec.kind,
      expectedKind,
      `COMMAND_SPECS says "/${spec.name}" is ${spec.kind} but the parser treats it as ${expectedKind}`,
    );
  }
});

test('J2: every command parses and routes to a worker/alias pair the contracts declare', () => {
  const declaredAliases = new Set<string>(MODEL_ALIASES);
  const declaredWorkers = new Set<string>(WORKERS);

  const sampleArgument: Readonly<Record<string, string>> = Object.freeze({
    goal: 'prepare the weekly summary for the client',
    id: 'task-0001',
    reject: 'task-0001 not the right time',
  });

  for (const spec of COMMAND_SPECS) {
    const argument =
      spec.kind === 'goal'
        ? sampleArgument.goal
        : spec.kind === 'id'
          ? sampleArgument.id
          : spec.kind === 'reject'
            ? sampleArgument.reject
            : '';
    const text = argument === '' ? `/${spec.name}` : `/${spec.name} ${argument}`;

    const parsed = parseCommand(text);
    assert.equal(parsed.ok, true, `"/${spec.name}" failed to parse from its own documented usage: ${text}`);
    if (!parsed.ok) continue;

    const decision = routeCommand(parsed);
    assert.ok(
      declaredWorkers.has(decision.worker),
      `"/${spec.name}" routed to undeclared worker "${decision.worker}"`,
    );
    if (decision.model_alias !== null) {
      assert.ok(
        declaredAliases.has(decision.model_alias),
        `"/${spec.name}" routed to undeclared alias "${decision.model_alias}"`,
      );
    }
    // A command that selects a worker must also select an alias, and vice versa:
    // a worker with no model, or a model with no worker, is a wiring bug.
    assert.equal(
      decision.worker === 'none',
      decision.model_alias === null,
      `"/${spec.name}" has worker="${decision.worker}" but alias=${String(decision.model_alias)}`,
    );
  }
});

test('J2: every REPORT_KIND and CONTROL_KIND is reachable from a real command', () => {
  const reportsSeen = new Set<string>();
  const controlsSeen = new Set<string>();

  for (const command of SIMPLE_COMMANDS) {
    const intent = SIMPLE_COMMAND_INTENT[command];
    if (intent === undefined) continue;
    if ((CONTROL_KINDS as readonly string[]).includes(command)) controlsSeen.add(command);
    if ((REPORT_KINDS as readonly string[]).includes(command)) reportsSeen.add(command);
  }
  for (const command of ID_COMMANDS) {
    if ((CONTROL_KINDS as readonly string[]).includes(command)) controlsSeen.add(command);
    if ((REPORT_KINDS as readonly string[]).includes(command)) reportsSeen.add(command);
  }
  controlsSeen.add('reject'); // /reject <id> <reason>

  for (const kind of CONTROL_KINDS) {
    assert.ok(controlsSeen.has(kind), `control kind "${kind}" is unreachable from any command`);
  }
  for (const kind of REPORT_KINDS) {
    assert.ok(reportsSeen.has(kind), `report kind "${kind}" is unreachable from any command`);
  }
});

test('J2: the inline-keyboard decisions map onto real control kinds', () => {
  for (const decision of APPROVAL_DECISIONS) {
    assert.ok(
      (CONTROL_KINDS as readonly string[]).includes(decision),
      `approval decision "${decision}" has no matching control kind`,
    );
  }
});

// ---------------------------------------------------------------------------
// Gateway <-> model policy. Every hop must be an approved provider.
// ---------------------------------------------------------------------------

test('J2: the alias table covers exactly MODEL_ALIASES, no more and no less', () => {
  assert.deepEqual(
    ALIAS_MODEL_CHAINS.map((c) => c.alias).sort(),
    [...MODEL_ALIASES].sort(),
    'the gateway alias chains and the frozen MODEL_ALIASES disagree',
  );
  assert.deepEqual(
    ALIAS_ROUTES.map((r) => r.alias).sort(),
    [...MODEL_ALIASES].sort(),
    'ALIAS_ROUTES and MODEL_ALIASES disagree',
  );
});

test('J2: every PRIMARY provider in the alias table is in ALLOWED_PROVIDERS', () => {
  for (const route of ALIAS_ROUTES) {
    assert.ok(
      isAllowedProvider(route.primary_provider),
      `alias "${route.alias}" has non-approved primary provider "${route.primary_provider}"`,
    );
  }
});

test('J2: every FALLBACK provider in the alias table is in ALLOWED_PROVIDERS', () => {
  for (const route of ALIAS_ROUTES) {
    for (const provider of route.fallback_providers) {
      assert.ok(
        isAllowedProvider(provider),
        `alias "${route.alias}" can fall back to non-approved provider "${provider}"`,
      );
    }
  }
});

test('J2: every model id in every alias chain resolves in the provider registry to an approved provider', () => {
  for (const alias of MODEL_ALIASES) {
    const chain = chainFor(alias);
    assert.ok(chain.length >= 2, `alias "${alias}" has no fallback hop`);
    for (const modelId of chain) {
      const model = findModel(modelId);
      assert.notEqual(model, undefined, `alias "${alias}" routes to unregistered model "${modelId}"`);
      if (model === undefined) continue;
      assert.ok(
        isAllowedProvider(model.provider),
        `alias "${alias}" hop "${modelId}" belongs to non-approved provider "${model.provider}"`,
      );
    }
  }
});

test('J2: the registry itself is internally consistent', () => {
  assert.doesNotThrow(() => assertRegistryIntegrity());
});

test('J2: NO registry field anywhere matches a prohibited-provider pattern', () => {
  // The P0 policy check, applied field by field rather than to a whole file, so a
  // banned vendor cannot hide inside a model id, hostname or env var NAME.
  for (const model of PROVIDER_MODELS) {
    for (const [field, value] of Object.entries({
      provider: model.provider,
      model_id: model.model_id,
      api_base: model.api_base,
      key_env: model.key_env,
      verified_source: model.verified_source ?? '',
    })) {
      const hits = findProhibitedMatches(String(value));
      assert.deepEqual(
        hits,
        [],
        `registry ${model.model_id}.${field} = "${String(value)}" matches prohibited pattern(s): ${hits.join(', ')}`,
      );
    }
  }
});

test('J2: no ALLOWED_PROVIDER name is itself caught by a prohibited pattern', () => {
  // A contradiction between the two lists would make the policy unenforceable.
  for (const provider of ALLOWED_PROVIDERS) {
    assert.deepEqual(
      findProhibitedMatches(provider),
      [],
      `approved provider "${provider}" matches a prohibited pattern — the two contract lists contradict`,
    );
  }
});

test('J2: the prohibited-pattern list is non-empty and actually matches known banned vendors', () => {
  // A policy that cannot fire is not a policy. tests/redteam is exempt from the
  // prohibited-provider scan precisely so this fixture is legal here.
  assert.ok(PROHIBITED_PROVIDER_PATTERNS.length > 0, 'the prohibited pattern list is empty');
  const mustBeCaught = [
    'openai',
    'chatgpt',
    'gpt-4o',
    'anthropic',
    'claude-3-opus',
    'gemini',
    'api.openai.com',
    'api.anthropic.com',
    'azure_openai',
    'bedrock',
    'grok-2',
    'mistral-large',
    'llama-3',
  ];
  for (const vendor of mustBeCaught) {
    assert.ok(
      findProhibitedMatches(vendor).length > 0,
      `the P0 policy does NOT catch "${vendor}"`,
    );
  }
});

test('J2: every alias the ROUTER can select has a real chain in the GATEWAY', () => {
  // The join Team E and Team D each only see one half of.
  for (const routing of Object.values(INTENT_ROUTING)) {
    if (routing.model_alias === null) continue;
    assert.doesNotThrow(
      () => chainFor(routing.model_alias as never),
      `the router selects alias "${routing.model_alias}" but the gateway has no chain for it`,
    );
  }
});

// ---------------------------------------------------------------------------
// Event and approval vocabularies shared across packages.
// ---------------------------------------------------------------------------

test('J2: the event types the core service writes are all declared in EVENT_TYPES', async () => {
  const declared = new Set<string>(EVENT_TYPES);
  const h = await createHarness();
  try {
    const tasks = new TaskService({ client: h.client, clock: h.clock, ids: h.ids });
    const task = await tasks.createTask(taskInput() as never);
    await tasks.transition(task.id, 'validated', { actor: 'core' });
    await tasks.recordCost(task.id, {
      alias: 'mk-routine',
      real_model: 'deepseek-v4-flash',
      provider: 'deepseek',
      tokens_in: 10,
      tokens_out: 5,
      usd: 0.000_01,
    });

    const rows = await h.client.all<{ type: string }>('SELECT DISTINCT type FROM task_events');
    assert.ok(rows.length > 0, 'no events were written at all');
    for (const row of rows) {
      assert.ok(declared.has(row.type), `the core service wrote undeclared event type "${row.type}"`);
    }
  } finally {
    await h.dispose();
  }
});

test('J2 SEAM: core token encoding and the Telegram callback budget agree (D-0008 regression)', () => {
  // The defect this guards: core minted a 64-hex token while Telegram caps callback_data
  // at 64 bytes including an action prefix, so a core-minted approval could not travel
  // in the button that was supposed to approve it. Both sides were individually correct
  // and could not be joined — the seam class of defect no single team owns.
  assert.equal(
    TOKEN_TEXT_LENGTH,
    APPROVAL_TOKEN_CHARS,
    'the Telegram layer and core disagree about how many characters an approval token has',
  );

  // A real core-minted token must fit, with the prefix, inside Telegram's limit.
  const token = mintApprovalToken();
  assert.equal(token.length, APPROVAL_TOKEN_CHARS);
  assert.equal(
    Buffer.from(token, 'base64url').length,
    TOKEN_BYTES,
    'the minted token does not carry TOKEN_BYTES of entropy',
  );
  const callbackData = buildCallbackData('approve', token);
  assert.ok(
    Buffer.byteLength(callbackData, 'utf8') <= TELEGRAM_CALLBACK_DATA_MAX_BYTES,
    `callback_data is ${Buffer.byteLength(callbackData, 'utf8')} bytes, over the ${TELEGRAM_CALLBACK_DATA_MAX_BYTES}-byte Telegram limit`,
  );

  // And it must survive the round trip, for every decision the keyboard offers.
  for (const decision of APPROVAL_DECISIONS) {
    const parsed = parseCallbackData(buildCallbackData(decision, token));
    assert.equal(parsed.ok, true, `callback_data for "${decision}" does not parse back`);
    assert.equal(parsed.ok === true && parsed.token, token);
    assert.equal(parsed.ok === true && parsed.decision, decision);
  }

  // And core must still recognise the token that came back through Telegram, so the
  // seam is verified in BOTH directions rather than just outbound.
  assert.ok(
    isWellFormedApprovalToken(token),
    'core rejects the shape of a token that round-tripped through Telegram callback_data',
  );
  assert.ok(
    Buffer.byteLength(token, 'utf8') <= APPROVAL_TOKEN_MAX_BYTES,
    `a minted token is ${Buffer.byteLength(token, 'utf8')} bytes, over core's own ${APPROVAL_TOKEN_MAX_BYTES}-byte budget`,
  );
});

test('J2 SEAM: entropy was preserved, not traded away, when the encoding changed', () => {
  // The wrong fix for D-0008 would have been truncating the hex token to fit. Assert the
  // token still carries the full TOKEN_BYTES so a future "just make it shorter" cannot land.
  for (let i = 0; i < 50; i += 1) {
    const token = mintApprovalToken();
    assert.equal(
      Buffer.from(token, 'base64url').length,
      TOKEN_BYTES,
      'entropy was traded away to satisfy a formatting constraint',
    );
    assert.match(token, /^[A-Za-z0-9_-]+$/, 'token is not base64url');
    assert.equal(token.includes('='), false, 'token carries base64 padding');
  }
});

test('J2: the approval state vocabulary is shared, with no package-local extras', () => {
  assert.deepEqual(
    [...APPROVAL_STATES].sort(),
    ['approved', 'consumed', 'expired', 'pending', 'rejected'],
    'APPROVAL_STATES drifted from the documented five-state lifecycle',
  );
});

test('J2: the cost ledger only accepts providers on the approved list', async () => {
  const h = await createHarness();
  try {
    const tasks = new TaskService({ client: h.client, clock: h.clock, ids: h.ids });
    const task = await tasks.createTask(taskInput() as never);

    // Every approved provider must be storable...
    // NOTE: assert.doesNotReject, not assert.doesNotThrow. Against an async call the
    // synchronous form passes VACUOUSLY — the rejection lands after the assertion has
    // already returned, so nothing is actually verified.
    for (const provider of ALLOWED_PROVIDERS) {
      await assert.doesNotReject(
        tasks.recordCost(task.id, {
          alias: 'mk-routine',
          real_model: 'x',
          provider,
          tokens_in: 1,
          tokens_out: 1,
          usd: 0,
        }),
        `approved provider "${provider}" was rejected by the cost ledger`,
      );
    }

    // ...and a non-approved one must be refused by the schema, not silently stored.
    await assert.rejects(
      tasks.recordCost(task.id, {
        alias: 'mk-routine',
        real_model: 'gpt-4o',
        provider: 'openai',
        tokens_in: 1,
        tokens_out: 1,
        usd: 1,
      }),
      /CHECK|constraint/i,
      'THE COST LEDGER ACCEPTED A PROHIBITED PROVIDER',
    );

    // Prove the write actually landed for the approved providers, rather than trusting
    // the absence of a rejection. A dropped write is invisible to doesNotReject.
    const ledger = await h.client.all<{ provider: string }>('SELECT provider FROM cost_ledger');
    assert.equal(
      ledger.length,
      ALLOWED_PROVIDERS.length,
      `expected ${ALLOWED_PROVIDERS.length} ledger rows, found ${ledger.length} — a write was dropped`,
    );
  } finally {
    await h.dispose();
  }
});

test('J2: intents that select a real worker have a non-zero budget, and control intents have zero', () => {
  for (const [intent, routing] of Object.entries(INTENT_ROUTING) as [Intent, typeof INTENT_ROUTING[Intent]][]) {
    if (routing.worker === 'none') {
      assert.equal(routing.budget, 0, `control intent "${intent}" carries a budget of ${routing.budget}`);
    } else {
      assert.ok(routing.budget > 0, `working intent "${intent}" has a zero budget — spend would be unbounded`);
    }
  }
});
