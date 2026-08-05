/**
 * TEAM J — J3 FAILURE INJECTION.
 *
 * Every failure here is injected through the packages' own dependency seams: fake
 * clocks, fake timers, scripted async functions, and a real on-disk SQLite file that
 * is genuinely closed and reopened. No network, no real sleeping, no Docker.
 *
 * What is being attacked:
 *  - a provider outage must open the breaker and fall back ONLY to approved providers
 *  - a hung dependency must not hang the health aggregate
 *  - a duplicate webhook delivery must cause exactly ONE side effect
 *  - a mid-transaction failure must leave NO partial rows
 *  - a process restart must preserve task state AND the emergency-stop flag
 *  - a replayed final failure must produce exactly ONE dead letter
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import test from 'node:test';

import { ALLOWED_PROVIDERS, findProhibitedMatches } from '../../packages/contracts/models.ts';
import type { AllowedProvider } from '../../packages/contracts/models.ts';
import { BUDGET } from '../../packages/contracts/budget.ts';
import { SERVICE_PORTS } from '../../packages/contracts/sql.ts';

import {
  CircuitOpenError,
  DEFAULT_BREAKER_CONFIG,
  createBreaker,
  isCircuitOpenError,
} from '../../packages/reliability/circuit-breaker.ts';
import {
  ENDPOINT_ENV_VARS,
  HTTP_COMPONENTS,
  healthCheckEvent,
  loopbackEndpoints,
  runHealthChecks,
} from '../../packages/reliability/health.ts';
import type { HealthDeps, HealthEndpoints } from '../../packages/reliability/health.ts';
import {
  enqueueDeadLetter,
  initDeadLetterStore,
  listDeadLetters,
} from '../../packages/reliability/dead-letter.ts';
import {
  admitIntake,
  engageEmergencyStop,
  initEmergencyStop,
  isStopped,
  resumeFromEmergencyStop,
} from '../../packages/reliability/emergency-stop.ts';
import { createEvent } from '../../packages/reliability/event.ts';
import { createSqliteClient } from '../../packages/reliability/sqlite-client.ts';
import {
  immediateTimer,
  manualClock,
  neverTimer,
  sequentialIds,
} from '../../packages/reliability/fakes.ts';
import { hang } from '../../packages/reliability/timing.ts';

import { SqliteClient } from '../../packages/core/sql/sqlite-client.ts';
import { migrate } from '../../packages/core/migrate.ts';
import { fixedClock, uuidSource } from '../../packages/core/clock.ts';
import { TaskService } from '../../packages/core/task-service.ts';
import { countRows } from '../../packages/core/event-store.ts';
import { taskInput } from '../../packages/core/test-support.ts';

import { handleUpdate } from '../../packages/telegram/dispatcher.ts';
import { createHarness, messageUpdate } from '../../packages/telegram/test-doubles.ts';

const TEST_EPOCH = '2026-08-04T09:00:00.000Z';

// ---------------------------------------------------------------------------
// Provider outage -> breaker opens -> approved-Chinese fallback only.
// ---------------------------------------------------------------------------

interface FakeProvider {
  readonly name: AllowedProvider;
  readonly calls: () => number;
}

/**
 * A minimal provider chain driven by real breakers. `down` providers always throw,
 * so a real outage is reproduced without a network.
 */
function providerChain(
  spec: readonly { readonly name: AllowedProvider; readonly down: boolean }[],
  clock: () => number,
) {
  const counts = new Map<string, number>();
  const breakers = new Map(
    spec.map((p) => [
      p.name,
      createBreaker(p.name, { ...DEFAULT_BREAKER_CONFIG, failure_threshold: 3 }, {
        clock,
        timer: neverTimer,
      }),
    ]),
  );

  const call = async (name: AllowedProvider): Promise<string> => {
    const provider = spec.find((p) => p.name === name);
    if (provider === undefined) throw new Error(`unknown provider ${name}`);
    const breaker = breakers.get(name);
    if (breaker === undefined) throw new Error(`no breaker for ${name}`);
    return breaker.exec(async () => {
      counts.set(name, (counts.get(name) ?? 0) + 1);
      if (provider.down) throw new Error(`${name}: connection refused`);
      return `answer from ${name}`;
    });
  };

  const attempt = async (): Promise<{ answer: string | null; tried: string[] }> => {
    const tried: string[] = [];
    for (const p of spec) {
      tried.push(p.name);
      try {
        return { answer: await call(p.name), tried };
      } catch {
        continue;
      }
    }
    return { answer: null, tried };
  };

  const providers: readonly FakeProvider[] = spec.map((p) => ({
    name: p.name,
    calls: () => counts.get(p.name) ?? 0,
  }));

  return { attempt, breakers, providers, call };
}

test('J3: a provider outage opens the breaker after the failure threshold', async () => {
  const clock = manualClock();
  const breaker = createBreaker(
    'deepseek',
    { ...DEFAULT_BREAKER_CONFIG, failure_threshold: 3 },
    { clock: clock.now, timer: neverTimer },
  );
  let attempts = 0;

  for (let i = 0; i < 3; i += 1) {
    await assert.rejects(
      breaker.exec(async () => {
        attempts += 1;
        throw new Error('connection refused');
      }),
    );
  }
  assert.equal(breaker.snapshot().state, 'open', 'the breaker did not open on a sustained outage');

  // While open, the downstream call must NOT be attempted at all.
  const before = attempts;
  await assert.rejects(
    breaker.exec(async () => {
      attempts += 1;
      return 'should not run';
    }),
    (error: unknown) => isCircuitOpenError(error),
  );
  assert.equal(attempts, before, 'the breaker admitted a call while open — money was spent');
  assert.ok(breaker.snapshot().total_rejected >= 1);
});

test('J3: with the primary provider down, the fallback is used and it is an APPROVED provider', async () => {
  const clock = manualClock();
  const chain = providerChain(
    [
      { name: 'deepseek', down: true },
      { name: 'zai', down: false },
      { name: 'moonshot', down: false },
    ],
    clock.now,
  );

  const { answer, tried } = await chain.attempt();
  assert.equal(answer, 'answer from zai', 'the chain did not fall back to the next provider');

  for (const name of tried) {
    assert.ok(
      (ALLOWED_PROVIDERS as readonly string[]).includes(name),
      `the chain tried a NON-APPROVED provider: ${name}`,
    );
    assert.deepEqual(findProhibitedMatches(name), [], `provider name matches a prohibited pattern: ${name}`);
  }
});

test('J3: with EVERY approved provider down, the call fails closed — it never reaches a western provider', async () => {
  const clock = manualClock();
  const chain = providerChain(
    ALLOWED_PROVIDERS.map((name) => ({ name, down: true })),
    clock.now,
  );

  const { answer, tried } = await chain.attempt();
  assert.equal(answer, null, 'an answer appeared while every approved provider was down');
  assert.deepEqual(
    [...tried].sort(),
    [...ALLOWED_PROVIDERS].sort(),
    'the fallback chain did not try exactly the approved provider set',
  );
  // The only correct behaviour is total failure. There is no "emergency" western hop.
  for (const name of tried) {
    assert.ok((ALLOWED_PROVIDERS as readonly string[]).includes(name));
  }
});

test('J3: once open, the breaker stops spending on the dead provider entirely', async () => {
  const clock = manualClock();
  const chain = providerChain(
    [
      { name: 'deepseek', down: true },
      { name: 'zai', down: false },
    ],
    clock.now,
  );

  for (let i = 0; i < 10; i += 1) await chain.attempt();

  const deepseek = chain.providers.find((p) => p.name === 'deepseek');
  assert.ok(deepseek !== undefined);
  // failure_threshold is 3, so at most 3 real calls should ever have been made.
  assert.ok(
    deepseek.calls() <= 3,
    `the dead provider was called ${deepseek.calls()} times; the breaker should have capped it at 3`,
  );
  assert.equal(chain.breakers.get('deepseek')?.snapshot().state, 'open');
});

test('J3: a recovered provider is only re-admitted after the cooldown, one trial at a time', async () => {
  const clock = manualClock();
  const cfg = { ...DEFAULT_BREAKER_CONFIG, failure_threshold: 2, cooldown_ms: 30_000, success_threshold: 2 };
  let healthy = false;
  const breaker = createBreaker('zai', cfg, { clock: clock.now, timer: neverTimer });
  const call = () =>
    breaker.exec(async () => {
      if (!healthy) throw new Error('still down');
      return 'ok';
    });

  await assert.rejects(call());
  await assert.rejects(call());
  assert.equal(breaker.snapshot().state, 'open');

  // Still inside the cooldown: refused without calling.
  await assert.rejects(call(), (e: unknown) => e instanceof CircuitOpenError);

  healthy = true;
  clock.advance(cfg.cooldown_ms + 1);
  assert.equal(await call(), 'ok', 'the trial call was not admitted after the cooldown');
  assert.equal(breaker.snapshot().state, 'half_open');
  assert.equal(await call(), 'ok');
  assert.equal(breaker.snapshot().state, 'closed', 'the breaker never closed after recovery');
});

// ---------------------------------------------------------------------------
// A hung dependency must not hang the health aggregate.
// ---------------------------------------------------------------------------

function healthDeps(overrides: Partial<HealthDeps> = {}): HealthDeps {
  const clock = manualClock();
  return {
    clock: clock.now,
    timer: immediateTimer,
    fetch: async () => ({ ok: true, status: 200 }),
    sql: null,
    // Explicit single-host opt-in (blocker B-18). runHealthChecks deliberately has NO
    // implicit loopback default — an unconfigured component reports critical rather than
    // quietly probing 127.0.0.1, which is what made B-18 invisible. A test fixture is one
    // of the few places where all-on-one-box is genuinely the right answer.
    endpoints: loopbackEndpoints(),
    hostMetrics: async () => ({ disk_used_pct: 10, ram_used_pct: 20, queue_depth: 1 }),
    newId: sequentialIds('health'),
    ...overrides,
  };
}

test('J3: an HTTP dependency that never responds does not hang the health aggregate', async () => {
  const report = await runHealthChecks(
    healthDeps({
      // Every HTTP probe hangs forever.
      fetch: () => hang<{ ok: boolean; status: number }>(),
    }),
  );
  assert.equal(report.overall, 'critical');
  const http = report.components.filter((c) =>
    ['litellm', 'n8n', 'openclaw', 'task-service'].includes(c.name),
  );
  assert.equal(http.length, 4);
  for (const component of http) {
    assert.equal(component.status, 'critical', `${component.name} did not time out`);
    assert.match(component.detail, /no response within/);
  }
  // The host checks still reported, so one hung dependency did not blind the rest.
  const disk = report.components.find((c) => c.name === 'disk');
  assert.equal(disk?.status, 'healthy', 'a hung HTTP probe suppressed the host metrics');
});

test('J3: host metrics that never resolve do not hang the aggregate either', async () => {
  const report = await runHealthChecks(
    healthDeps({ hostMetrics: () => hang<never>() }),
  );
  for (const name of ['disk', 'ram', 'queue-depth']) {
    const component = report.components.find((c) => c.name === name);
    assert.equal(component?.status, 'critical', `${name} did not time out`);
  }
  // HTTP checks were unaffected.
  assert.equal(report.components.find((c) => c.name === 'litellm')?.status, 'healthy');
});

test('J3: a dependency that THROWS is reported critical, not propagated', async () => {
  const report = await runHealthChecks(
    healthDeps({
      fetch: async () => {
        throw new Error('DNS failure');
      },
      hostMetrics: async () => {
        throw new Error('sysctl unavailable');
      },
    }),
  );
  assert.equal(report.overall, 'critical');
  assert.equal(report.unhealthy.length, report.components.length);
  for (const component of report.components) {
    assert.equal(component.status, 'critical');
  }
});

test('J3: every hung / throwing dependency still yields a complete component list', async () => {
  // A partial report is worse than a bad report: the operator would not know what
  // was not measured.
  const variants: readonly Partial<HealthDeps>[] = Object.freeze([
    {},
    { fetch: () => hang<{ ok: boolean; status: number }>() },
    { hostMetrics: () => hang<never>() },
    {
      fetch: () => hang<{ ok: boolean; status: number }>(),
      hostMetrics: () => hang<never>(),
    },
    {
      sql: {
        get: () => {
          throw new Error('db gone');
        },
      } as never,
    },
  ]);
  for (const variant of variants) {
    const report = await runHealthChecks(healthDeps(variant));
    assert.equal(report.components.length, 8, 'the report dropped a component under failure');
    const names = report.components.map((c) => c.name).sort();
    assert.deepEqual(names, [
      'disk',
      'litellm',
      'n8n',
      'openclaw',
      'postgres',
      'queue-depth',
      'ram',
      'task-service',
    ]);
  }
});

// ---------------------------------------------------------------------------
// Endpoint MISCONFIGURATION (blocker B-18). A component that is not configured must
// fail loud and name the variable — without ever echoing its value.
// ---------------------------------------------------------------------------

/** Builds an endpoints object with one component overridden. */
function endpointsWith(name: keyof HealthEndpoints, value: string | undefined): HealthEndpoints {
  return Object.freeze({ ...loopbackEndpoints(), [name]: value });
}

test('J3: an unconfigured endpoint reports critical and NAMES the missing variable', async () => {
  for (const component of HTTP_COMPONENTS) {
    for (const missing of [undefined, '', '   ']) {
      const report = await runHealthChecks(
        healthDeps({ endpoints: endpointsWith(component, missing) }),
      );
      const found = report.components.find((c) => c.name === component);

      assert.equal(
        found?.status,
        'critical',
        `${component} with ${JSON.stringify(missing)} was not reported critical`,
      );
      assert.ok(
        found?.detail.includes(ENDPOINT_ENV_VARS[component]),
        `${component} detail does not name ${ENDPOINT_ENV_VARS[component]}: ${found?.detail}`,
      );
      // The component must still APPEAR. Silently dropping it is how a dependency
      // disappears from a health report while looking fine.
      assert.equal(report.components.length, 8);
      assert.ok(report.unhealthy.includes(component));
    }
  }
});

test('J3: a misconfigured endpoint is DISTINGUISHABLE from a genuine outage', async () => {
  // Team I flagged this as a residual risk: both surface as `critical`, so an alert rule
  // reading `status` alone cannot tell "nobody configured this" from "the service is down".
  // Pin that the DETAIL strings differ and each is self-describing, so an alert rule can
  // branch on detail even though status is identical.
  const misconfigured = await runHealthChecks(
    healthDeps({ endpoints: endpointsWith('litellm', undefined) }),
  );
  const outage = await runHealthChecks(
    healthDeps({ fetch: async () => ({ ok: false, status: 503 }) }),
  );

  const misconfiguredDetail = misconfigured.components.find((c) => c.name === 'litellm')?.detail ?? '';
  const outageDetail = outage.components.find((c) => c.name === 'litellm')?.detail ?? '';

  assert.equal(misconfigured.components.find((c) => c.name === 'litellm')?.status, 'critical');
  assert.equal(outage.components.find((c) => c.name === 'litellm')?.status, 'critical');
  assert.notEqual(
    misconfiguredDetail,
    outageDetail,
    'a misconfiguration and an outage are indistinguishable even by detail string',
  );
  assert.match(misconfiguredDetail, /not configured|misconfigured/);
  assert.match(outageDetail, /HTTP 503/);
});

test('J3: a malformed or non-HTTP endpoint reports critical without echoing the value', async () => {
  // Compose at runtime so this source holds no literal credential-shaped string.
  const password = ['J4CANARY', 'endpointsecret'].join('');
  const badEndpoints: readonly { readonly label: string; readonly value: string }[] = Object.freeze([
    { label: 'not a URL', value: 'not-a-url' },
    { label: 'relative', value: '/health' },
    { label: 'bare host', value: '127.0.0.1:4000' },
    { label: 'wrong scheme', value: 'ftp://127.0.0.1:4000' },
    { label: 'file scheme', value: 'file:///etc/passwd' },
    { label: 'embedded credentials', value: `http://mkapp:${password}@127.0.0.1:4000` },
  ]);

  for (const bad of badEndpoints) {
    const report = await runHealthChecks(
      healthDeps({ endpoints: endpointsWith('litellm', bad.value) }),
    );
    const found = report.components.find((c) => c.name === 'litellm');

    assert.equal(found?.status, 'critical', `${bad.label} was not reported critical`);
    assert.ok(
      found?.detail.includes(ENDPOINT_ENV_VARS.litellm),
      `${bad.label} detail does not name the variable: ${found?.detail}`,
    );
    // The detail lands in a persisted, forwarded health.check event. A misconfigured URL
    // is exactly where a credential gets pasted, so the value must never be echoed.
    assert.equal(
      found?.detail.includes(bad.value),
      false,
      `${bad.label}: the detail echoed the configured value: ${found?.detail}`,
    );
    assert.equal(
      JSON.stringify(report).includes(password),
      false,
      `${bad.label}: a credential embedded in the endpoint leaked into the health report`,
    );
  }
});

test('J3: a credential in an endpoint never reaches the persisted health.check event', async () => {
  const password = ['J4CANARY', 'eventleak'].join('');
  const clock = manualClock();
  const report = await runHealthChecks(
    healthDeps({
      clock: clock.now,
      endpoints: endpointsWith('n8n', `http://admin:${password}@127.0.0.1:5678`),
    }),
  );
  const event = healthCheckEvent(report, { clock: clock.now, newId: sequentialIds('ev') });

  assert.equal(
    JSON.stringify(event).includes(password),
    false,
    'the health.check event carries a credential from a misconfigured endpoint',
  );
  assert.equal(event.type, 'health.check');
  assert.equal(report.components.find((c) => c.name === 'n8n')?.status, 'critical');
});

test('J3: one misconfigured component does not suppress the healthy ones', async () => {
  const report = await runHealthChecks(
    healthDeps({ endpoints: endpointsWith('openclaw', undefined) }),
  );
  assert.equal(report.components.find((c) => c.name === 'openclaw')?.status, 'critical');
  for (const other of ['litellm', 'n8n', 'task-service']) {
    assert.equal(
      report.components.find((c) => c.name === other)?.status,
      'healthy',
      `${other} was dragged down by an unrelated misconfiguration`,
    );
  }
  assert.equal(report.overall, 'critical');
});

test('J3: loopbackEndpoints covers every HTTP component and uses the frozen SERVICE_PORTS', () => {
  const endpoints = loopbackEndpoints();
  for (const component of HTTP_COMPONENTS) {
    const value = endpoints[component];
    assert.equal(typeof value, 'string', `loopbackEndpoints omits ${component}`);
    assert.doesNotThrow(() => new URL(value as string), `${component} URL is malformed`);
  }
  // Ports must come from the contract, not be written out again here.
  assert.ok((endpoints.litellm ?? '').endsWith(`:${SERVICE_PORTS.litellm}`));
  assert.ok((endpoints.n8n ?? '').endsWith(`:${SERVICE_PORTS.n8n}`));
  assert.ok((endpoints.openclaw ?? '').endsWith(`:${SERVICE_PORTS.openclaw}`));
  assert.ok((endpoints['task-service'] ?? '').endsWith(`:${SERVICE_PORTS.task_service}`));
});

test('J3: a missing SqlClient is reported critical, never assumed healthy', async () => {
  const report = await runHealthChecks(healthDeps({ sql: null }));
  const postgres = report.components.find((c) => c.name === 'postgres');
  assert.equal(postgres?.status, 'critical', 'an absent database was reported as healthy');
});

// ---------------------------------------------------------------------------
// Duplicate webhook delivery -> exactly one side effect.
// ---------------------------------------------------------------------------

test('J3: a duplicate webhook delivery of the same update causes exactly one task', async () => {
  const h = createHarness();
  const update = messageUpdate({ updateId: 4242, text: '/research two competitors in Austin' });

  const outcomes = [];
  for (let i = 0; i < 5; i += 1) outcomes.push(await handleUpdate(update, h.deps));

  assert.equal(outcomes[0].kind, 'submitted');
  for (const outcome of outcomes.slice(1)) {
    assert.deepEqual(outcome, { kind: 'ignored', reason: 'duplicate' });
  }
  assert.equal(h.tasks.submissions().length, 1, 'a duplicate delivery created a second task');
  assert.equal(h.transport.texts().length, 1, 'a duplicate delivery sent a second reply');
});

test('J3: CONCURRENT duplicate deliveries still cause exactly one task', async () => {
  const h = createHarness();
  const update = messageUpdate({ updateId: 5150, text: '/content draft a caption' });

  const outcomes = await Promise.all(
    Array.from({ length: 8 }, () => handleUpdate(update, h.deps)),
  );
  const submitted = outcomes.filter((o) => o.kind === 'submitted');
  assert.equal(submitted.length, 1, `concurrent duplicates produced ${submitted.length} tasks`);
  assert.equal(h.tasks.submissions().length, 1);
});

test('J3: a duplicate callback query is answered once and controls once', async () => {
  const h = createHarness();
  const update = {
    update_id: 9,
    callback_query: {
      id: 'dup-query-1',
      from: { id: 111222333, is_bot: false, first_name: 'Op' },
      data: 'garbage',
    },
  };
  const first = await handleUpdate(update, h.deps);
  const second = await handleUpdate(update, h.deps);
  assert.notDeepEqual(first, { kind: 'ignored', reason: 'duplicate' });
  assert.deepEqual(second, { kind: 'ignored', reason: 'duplicate' });
});

test('J3: the idempotency key carried downstream is stable across deliveries', async () => {
  const h = createHarness();
  const update = messageUpdate({ updateId: 777, text: '/research market sizing' });
  await handleUpdate(update, h.deps);
  const submission = h.tasks.submissions()[0];
  assert.equal(submission.idempotency_key, 'telegram:update:777');
  assert.equal(submission.source, 'telegram');
});

test('J3: replaying the same idempotency key into the task service creates one row and one event', () => {
  const client = new SqliteClient({ location: ':memory:' });
  try {
    migrate(client, { dialect: 'sqlite' });
    const tasks = new TaskService({ client, clock: fixedClock(TEST_EPOCH), ids: uuidSource });
    const input = taskInput({ idempotency_key: 'telegram:update:777' }) as never;

    const first = tasks.createTask(input);
    const ids = new Set<string>([first.id]);
    for (let i = 0; i < 5; i += 1) ids.add(tasks.createTask(input).id);

    assert.equal(ids.size, 1, 'a replayed idempotency key produced more than one task id');
    assert.equal(countRows(client, 'tasks'), 1);
    assert.equal(countRows(client, 'task_events'), 1, 'a replay appended a duplicate event');
  } finally {
    client.close();
  }
});

// ---------------------------------------------------------------------------
// A mid-transaction failure must leave no partial rows.
// ---------------------------------------------------------------------------

test('J3: a failure inside a transaction leaves no partial rows', () => {
  const client = new SqliteClient({ location: ':memory:' });
  try {
    migrate(client, { dialect: 'sqlite' });
    const tasks = new TaskService({ client, clock: fixedClock(TEST_EPOCH), ids: uuidSource });
    const task = tasks.createTask(taskInput() as never);

    const tasksBefore = countRows(client, 'tasks');
    const eventsBefore = countRows(client, 'task_events');
    const auditBefore = countRows(client, 'audit_log');

    assert.throws(() => {
      client.transaction(() => {
        client.run('UPDATE tasks SET state = ? WHERE id = ?', ['validated', task.id]);
        client.run(
          `INSERT INTO task_events (id, type, idempotency_key, task_id, actor, occurred_at, payload)
           VALUES (?,?,?,?,?,?,?)`,
          [
            '11111111-1111-4111-8111-111111111111',
            'task.state_changed',
            'partial:1',
            task.id,
            'attacker',
            TEST_EPOCH,
            '{}',
          ],
        );
        throw new Error('injected mid-transaction failure');
      });
    }, /injected mid-transaction failure/);

    assert.equal(countRows(client, 'tasks'), tasksBefore);
    assert.equal(countRows(client, 'task_events'), eventsBefore, 'a partial event row survived rollback');
    assert.equal(countRows(client, 'audit_log'), auditBefore);
    assert.equal(tasks.getTask(task.id)?.state, 'received', 'a rolled-back state change persisted');
  } finally {
    client.close();
  }
});

test('J3: an illegal transition leaves state, events and audit completely untouched', () => {
  const client = new SqliteClient({ location: ':memory:' });
  try {
    migrate(client, { dialect: 'sqlite' });
    const tasks = new TaskService({ client, clock: fixedClock(TEST_EPOCH), ids: uuidSource });
    const task = tasks.createTask(taskInput() as never);

    const before = {
      state: task.state,
      events: countRows(client, 'task_events'),
      audit: countRows(client, 'audit_log'),
    };

    assert.throws(() => tasks.transition(task.id, 'completed', { actor: 'attacker' }));

    assert.equal(tasks.getTask(task.id)?.state, before.state);
    assert.equal(countRows(client, 'task_events'), before.events, 'a refused transition wrote an event');
    assert.equal(countRows(client, 'audit_log'), before.audit, 'a refused transition wrote an audit row');
  } finally {
    client.close();
  }
});

test('J3: a state change and its audit row are never separable', () => {
  const client = new SqliteClient({ location: ':memory:' });
  try {
    migrate(client, { dialect: 'sqlite' });
    const tasks = new TaskService({ client, clock: fixedClock(TEST_EPOCH), ids: uuidSource });
    const task = tasks.createTask(taskInput() as never);

    const eventsBefore = countRows(client, 'task_events');
    const auditBefore = countRows(client, 'audit_log');
    tasks.transition(task.id, 'validated', { actor: 'core' });

    assert.equal(countRows(client, 'task_events'), eventsBefore + 1);
    assert.equal(
      countRows(client, 'audit_log'),
      auditBefore + 1,
      'state moved without an audit row — there is a window with no trail',
    );
  } finally {
    client.close();
  }
});

// ---------------------------------------------------------------------------
// Restart recovery: close and genuinely reopen the database file.
// ---------------------------------------------------------------------------

test('J3: task state survives a real close-and-reopen of the database file', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'mk-j3-restart-'));
  const file = path.join(dir, 'restart.sqlite');
  let taskId = '';
  try {
    // --- process 1 ---
    const first = new SqliteClient({ location: file });
    migrate(first, { dialect: 'sqlite' });
    const tasks1 = new TaskService({ client: first, clock: fixedClock(TEST_EPOCH), ids: uuidSource });
    const created = tasks1.createTask(taskInput({ idempotency_key: 'restart:1' }) as never);
    taskId = created.id;
    tasks1.transition(taskId, 'validated', { actor: 'core' });
    tasks1.transition(taskId, 'planned', { actor: 'core' });
    first.close();
    assert.equal(first.isOpen, false);

    // --- process 2: a genuinely new client over the same file ---
    const second = new SqliteClient({ location: file });
    const migration = migrate(second, { dialect: 'sqlite' });
    assert.equal(migration.applied, false, 'the schema was re-applied instead of recognised');

    const tasks2 = new TaskService({ client: second, clock: fixedClock(TEST_EPOCH), ids: uuidSource });
    const recovered = tasks2.getTask(taskId);
    assert.ok(recovered !== undefined, 'the task vanished across the restart');
    assert.equal(recovered.state, 'planned', 'the task state was lost across the restart');

    // The idempotency key must still be honoured after the restart, so a replayed
    // upstream delivery cannot duplicate work that already happened.
    const replayed = tasks2.createTask(taskInput({ idempotency_key: 'restart:1' }) as never);
    assert.equal(replayed.id, taskId, 'idempotency was lost across the restart');
    assert.equal(countRows(second, 'tasks'), 1);

    second.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('J3: the emergency-stop flag survives a real close-and-reopen (stopped stays stopped)', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'mk-j3-stop-'));
  const file = path.join(dir, 'stop.sqlite');
  const clock = manualClock();
  try {
    // --- process 1: engage the stop, then "crash" ---
    const first = createSqliteClient(file);
    initEmergencyStop(first);
    const engaged = engageEmergencyStop(
      first,
      {
        actor: 'tg:111222333',
        reason: 'runaway spend detected',
        in_flight: [
          { task_id: 't-1', risk: 'critical', state: 'running' },
          { task_id: 't-2', risk: 'low', state: 'running' },
        ],
      },
      { clock: clock.now, newId: sequentialIds('ev') },
    );
    assert.equal(engaged.flag.stopped, true);
    assert.deepEqual([...engaged.marked_for_cancellation], ['t-1'], 'risk filtering is wrong');
    first.close();

    // --- process 2: a fresh client must still be stopped ---
    const second = createSqliteClient(file);
    assert.equal(isStopped(second), true, 'THE EMERGENCY STOP DID NOT SURVIVE THE RESTART');

    // New spending work is refused...
    const newWork = admitIntake(second, { read_only: false, description: 'run a research task' });
    assert.equal(newWork.admitted, false, 'new work was admitted while stopped');
    // ...but read-only status still answers, so the operator is not locked out.
    const status = admitIntake(second, { read_only: true, description: '/status' });
    assert.equal(status.admitted, true, 'the operator was locked out of their own diagnostics');

    // A controlled resume clears it, and that also survives.
    resumeFromEmergencyStop(
      second,
      { actor: 'tg:111222333', reason: 'spend investigated' },
      { clock: clock.now, newId: sequentialIds('ev2') },
    );
    second.close();

    const third = createSqliteClient(file);
    assert.equal(isStopped(third), false, 'the resume did not survive the restart');
    assert.equal(admitIntake(third, { read_only: false, description: 'work' }).admitted, true);
    third.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('J3: a crash DURING the stop transaction leaves the flag consistent, never half-set', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'mk-j3-stop2-'));
  const file = path.join(dir, 'stop.sqlite');
  const clock = manualClock();
  try {
    const client = createSqliteClient(file);
    initEmergencyStop(client);

    assert.throws(() => {
      client.transaction(() => {
        client.run(
          `INSERT INTO system_flags (key, value, actor, reason, updated_at) VALUES (?,?,?,?,?)`,
          ['emergency_stop', 'on', 'attacker', 'half-written', new Date(clock.now()).toISOString()],
        );
        throw new Error('crash mid-stop');
      });
    }, /crash mid-stop/);

    assert.equal(isStopped(client), false, 'a rolled-back stop left the system in a half-stopped state');
    client.close();

    const reopened = createSqliteClient(file);
    assert.equal(isStopped(reopened), false);
    reopened.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('J3: the iteration cap survives a restart — a resumed task cannot loop past it', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'mk-j3-cap-'));
  const file = path.join(dir, 'cap.sqlite');
  try {
    const first = new SqliteClient({ location: file });
    migrate(first, { dialect: 'sqlite' });
    const tasks1 = new TaskService({ client: first, clock: fixedClock(TEST_EPOCH), ids: uuidSource });
    const task = tasks1.createTask(
      taskInput({ idempotency_key: 'cap:1', max_iterations: 2 }) as never,
    );
    tasks1.transition(task.id, 'validated', { actor: 'core' });
    tasks1.transition(task.id, 'planned', { actor: 'core' });
    tasks1.transition(task.id, 'queued', { actor: 'core' });
    tasks1.transition(task.id, 'running', { actor: 'core' });
    tasks1.transition(task.id, 'failed', { actor: 'core' });
    tasks1.transition(task.id, 'queued', { actor: 'core' });
    tasks1.transition(task.id, 'running', { actor: 'core' });
    assert.equal(tasks1.getTask(task.id)?.iterations, 2);
    first.close();

    const second = new SqliteClient({ location: file });
    const tasks2 = new TaskService({ client: second, clock: fixedClock(TEST_EPOCH), ids: uuidSource });
    tasks2.transition(task.id, 'failed', { actor: 'core' });
    const outcome = tasks2.transition(task.id, 'queued', { actor: 'core' });
    assert.equal(outcome.to, 'queued');
    const capped = tasks2.transition(task.id, 'running', { actor: 'core' });
    assert.equal(capped.quarantined, true, 'the iteration cap was reset by the restart');
    assert.equal(capped.to, 'quarantined');
    second.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// A replayed final failure must produce exactly ONE dead letter.
// ---------------------------------------------------------------------------

test('J3: a replayed final failure produces exactly one dead letter', () => {
  const client = createSqliteClient(':memory:');
  const clock = manualClock();
  try {
    initDeadLetterStore(client);
    const event = createEvent(
      {
        type: 'task.result',
        idempotency_key: 'telegram:update:777',
        task_id: 't-1',
        actor: 'worker:hermes',
        payload: { note: 'provider unavailable' },
      },
      { clock: clock.now, newId: sequentialIds('ev') },
    );

    const results = [];
    for (let attempt = 1; attempt <= 6; attempt += 1) {
      clock.advance(1_000);
      results.push(
        enqueueDeadLetter(
          client,
          { event, attempts: attempt, reason: 'all providers exhausted' },
          { clock: clock.now, newId: sequentialIds('dl') },
        ),
      );
    }

    assert.equal(results[0].created, true);
    for (const result of results.slice(1)) {
      assert.equal(result.created, false, 'a replayed failure created a second dead letter');
    }

    const rows = listDeadLetters(client);
    assert.equal(rows.length, 1, `the dead-letter queue holds ${rows.length} rows for one failure`);
    assert.equal(rows[0].attempts, 6, 'the highest attempt count was not retained');
    assert.equal(rows[0].status, 'dead');
    assert.equal(
      countAll(client, 'dead_letters', 'telegram:update:777'),
      1,
      'the idempotency key is not unique in the queue',
    );
  } finally {
    client.close();
  }
});

function countAll(client: ReturnType<typeof createSqliteClient>, table: string, key: string): number {
  const row = client.get<{ n: number }>(
    `SELECT COUNT(*) AS n FROM ${table} WHERE idempotency_key = ?`,
    [key],
  );
  return row === undefined ? 0 : Number(row.n);
}

test('J3: two genuinely DIFFERENT failures produce two dead letters', () => {
  // Guards against the previous test passing because enqueue is broken and never inserts.
  const client = createSqliteClient(':memory:');
  const clock = manualClock();
  try {
    initDeadLetterStore(client);
    for (const key of ['telegram:update:1', 'telegram:update:2']) {
      const event = createEvent(
        { type: 'task.result', idempotency_key: key, task_id: 't', actor: 'w', payload: {} },
        { clock: clock.now, newId: sequentialIds(`ev-${key}`) },
      );
      enqueueDeadLetter(
        client,
        { event, attempts: 3, reason: 'exhausted' },
        { clock: clock.now, newId: sequentialIds(`dl-${key}`) },
      );
    }
    assert.equal(listDeadLetters(client).length, 2);
  } finally {
    client.close();
  }
});

test('J3: a dead letter enqueued inside a rolled-back transaction does not persist', () => {
  const client = createSqliteClient(':memory:');
  const clock = manualClock();
  try {
    initDeadLetterStore(client);
    const event = createEvent(
      { type: 'task.result', idempotency_key: 'rollback:1', task_id: 't', actor: 'w', payload: {} },
      { clock: clock.now, newId: sequentialIds('ev') },
    );

    assert.throws(() => {
      client.transaction(() => {
        enqueueDeadLetter(
          client,
          { event, attempts: 1, reason: 'exhausted' },
          { clock: clock.now, newId: sequentialIds('dl') },
        );
        throw new Error('crash after enqueue');
      });
    }, /crash after enqueue/);

    assert.equal(listDeadLetters(client).length, 0, 'a rolled-back dead letter persisted');
  } finally {
    client.close();
  }
});

test('J3: the global iteration cap in the frozen contract is what the service enforces', () => {
  // A task cannot raise its own cap above policy by asking for a bigger number.
  assert.equal(TaskService.iterationCap(1_000_000), BUDGET.MAX_AGENT_ITERATIONS);
  assert.equal(TaskService.iterationCap(2), 2, 'a stricter per-task cap was ignored');
});
