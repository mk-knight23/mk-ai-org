/**
 * Failure-injection scenarios that cross module boundaries. Owner: Team I.
 *
 * These prove the modules compose correctly, which unit tests cannot show:
 *   - provider outage -> retry -> breaker opens -> dead letter -> recovery
 *   - duplicate event delivery -> exactly one side effect
 *   - a stopped system refuses work but still answers status
 *   - health critical -> bounded restart -> escalation
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import type { EventEnvelope } from '../contracts/events.ts';
import type { AsyncSqlClient } from '../contracts/sql.ts';
import { createAsyncSqliteClient } from './async-sqlite-client.ts';
import { createBreaker, isCircuitOpenError } from './circuit-breaker.ts';
import type { BreakerConfig } from './circuit-breaker.ts';
import { runWithRetry } from './retry.ts';
import type { RetryConfig } from './retry.ts';
import {
  enqueueDeadLetter,
  initDeadLetterStore,
  listDeadLetters,
  requeueDeadLetter,
} from './dead-letter.ts';
import { loopbackEndpoints, runHealthChecks } from './health.ts';
import type { FetchLike, HostMetrics } from './health.ts';
import { recoverComponent } from './supervisor.ts';
import { admitIntake, engageEmergencyStop, initEmergencyStop } from './emergency-stop.ts';
import { evaluateBudget, readOnlyRequest } from './budget-guard.ts';
import { manualClock, neverTimer, recordingTimer, sequentialIds } from './fakes.ts';
import { SERVICE_PORTS } from '../contracts/sql.ts';

const BREAKER_CFG: BreakerConfig = Object.freeze({
  failure_threshold: 3,
  rolling_window_ms: 60_000,
  cooldown_ms: 10_000,
  half_open_max_calls: 1,
  success_threshold: 1,
  call_timeout_ms: 5_000,
});

const RETRY_CFG: RetryConfig = Object.freeze({
  max_attempts: 3,
  base_delay_ms: 100,
  max_delay_ms: 1_000,
  backoff_factor: 2,
  jitter_ratio: 0,
  total_deadline_ms: 60_000,
});

function taskEvent(key: string): EventEnvelope<{ goal: string }> {
  return Object.freeze({
    id: `evt-${key}`,
    type: 'task.received' as const,
    idempotency_key: key,
    task_id: 'task-77',
    actor: 'telegram:operator',
    occurred_at: '2026-08-04T10:00:00.000Z',
    payload: { goal: 'summarise three articles' },
  });
}

test('provider outage: retry, breaker opens, dead letter, then recovery', async (t) => {
  const sql: AsyncSqlClient = createAsyncSqliteClient(':memory:');
  await initDeadLetterStore(sql);
  t.after(() => sql.close());

  const clock = manualClock(0);
  const timer = recordingTimer(clock);
  const deps = { clock: clock.now, newId: sequentialIds('dl') };
  const breaker = createBreaker('model-router', BREAKER_CFG, {
    clock: clock.now,
    timer: neverTimer,
  });

  let providerUp = false;
  let providerCalls = 0;
  const callProvider = async (): Promise<string> => {
    providerCalls += 1;
    if (!providerUp) throw new Error('upstream provider 503');
    return 'model output';
  };

  return (async () => {
    // 1. Outage: retry exhausts its attempts, each failure charged to the breaker.
    const first = await runWithRetry(
      () => breaker.exec(callProvider),
      RETRY_CFG,
      { clock: clock.now, timer: timer.factory, jitter: () => 0.5 },
    );
    assert.equal(first.ok, false);
    assert.equal(first.stop_reason, 'attempts_exhausted');
    assert.equal(providerCalls, 3);
    assert.equal(breaker.snapshot().state, 'open', 'three failures tripped the breaker');

    // 2. While open, the next task fails fast and never reaches the provider.
    const second = await runWithRetry(
      () => breaker.exec(callProvider),
      RETRY_CFG,
      { clock: clock.now, timer: timer.factory, jitter: () => 0.5 },
    );
    assert.equal(second.ok, false);
    assert.ok(isCircuitOpenError(second.error));
    assert.equal(providerCalls, 3, 'the open breaker shielded the dead provider');

    // 3. Final failure is dead-lettered with the full context.
    const dl = await enqueueDeadLetter(
      sql,
      { event: taskEvent('outage-1'), attempts: first.attempts, reason: first.reason },
      deps,
    );
    assert.equal(dl.created, true);
    assert.equal(dl.row.attempts, 3);
    assert.equal((await listDeadLetters(sql, { status: 'dead' })).length, 1);

    // 4. Provider recovers; after the cooldown the breaker probes and closes.
    providerUp = true;
    clock.advance(BREAKER_CFG.cooldown_ms);
    const replay = await requeueDeadLetter(sql, dl.row.id, deps);
    assert.equal(replay.requeued, true);
    assert.deepEqual(replay.replay?.payload, { goal: 'summarise three articles' });

    const third = await runWithRetry(
      () => breaker.exec(callProvider),
      RETRY_CFG,
      { clock: clock.now, timer: timer.factory, jitter: () => 0.5 },
    );
    assert.equal(third.ok, true);
    assert.equal(third.value, 'model output');
    assert.equal(breaker.snapshot().state, 'closed', 'one good call closed the breaker');
  })();
});

test('duplicate event delivery causes exactly one side effect', async (t) => {
  const sql = createAsyncSqliteClient(':memory:');
  await initDeadLetterStore(sql);
  t.after(() => sql.close());

  const clock = manualClock(0);
  const deps = { clock: clock.now, newId: sequentialIds('dl') };

  // The same source event is delivered five times by an at-least-once bus.
  const results = [];
  for (let i = 0; i < 5; i += 1) {
    clock.advance(250);
    results.push(
      await enqueueDeadLetter(
        sql,
        { event: taskEvent('bus-redelivery'), attempts: 3, reason: 'worker timeout' },
        deps,
      ),
    );
  }

  assert.equal(results.filter((r) => r.created).length, 1, 'exactly one dead letter created');
  assert.equal(results.filter((r) => !r.created).length, 4);
  assert.equal((await listDeadLetters(sql)).length, 1);
  const ids = new Set(results.map((r) => r.row.id));
  assert.equal(ids.size, 1, 'all five deliveries resolved to the same row');
});

test('a critical component escalates when bounded restarts do not fix it', async (t) => {
  const clock = manualClock(0);
  const sql = createAsyncSqliteClient(':memory:');
  t.after(() => sql.close());

  // n8n is refusing connections.
  const fetch: FetchLike = async (url) =>
    url.includes(`:${SERVICE_PORTS.n8n}`) ? { ok: false, status: 502 } : { ok: true, status: 200 };
  const hostMetrics = async (): Promise<HostMetrics> => ({
    disk_used_pct: 30,
    ram_used_pct: 40,
    queue_depth: 2,
  });

  const report = await runHealthChecks({
    clock: clock.now,
    timer: neverTimer,
    fetch,
    sql,
    hostMetrics,
    endpoints: loopbackEndpoints(),
    timeout_ms: 500,
  });
  assert.equal(report.overall, 'critical');
  const n8n = report.components.find((c) => c.name === 'n8n');
  assert.equal(n8n?.status, 'critical');

  // Restarts never help: the supervisor stops at the cap and escalates.
  const timer = recordingTimer(clock);
  let restarts = 0;
  const outcome = await recoverComponent(
    'n8n',
    { alreadyHealthy: false, detail: n8n?.detail ?? '' },
    {
      clock: clock.now,
      timer: timer.factory,
      jitter: () => 0.5,
      restart: async () => {
        restarts += 1;
      },
      probe: async () => false,
      newId: sequentialIds('evt'),
    },
  );

  assert.equal(outcome.kind, 'escalated');
  assert.equal(restarts, 3, 'restart attempts are bounded');
  assert.equal(outcome.event?.type, 'incident.opened');
});

test('a stopped system refuses spending work but still answers status', async (t) => {
  const sql = createAsyncSqliteClient(':memory:');
  await initEmergencyStop(sql);
  t.after(() => sql.close());

  const clock = manualClock(0);
  await engageEmergencyStop(
    sql,
    {
      actor: 'reliability.budget-guard',
      reason: 'monthly hard stop reached',
      in_flight: [{ task_id: 'task-heavy', risk: 'high', state: 'running' }],
    },
    { clock: clock.now, newId: sequentialIds('evt') },
  );

  // Intake gate and budget guard agree: no new spend.
  assert.equal((await admitIntake(sql, { read_only: false, description: 'research' })).admitted, false);
  const spendVerdict = evaluateBudget(
    {
      month_spent_usd: 15,
      day_spent_usd: 1,
      running_expensive_jobs: 0,
      emergency_stopped: true,
    },
    {
      kind: 'routine',
      estimated_usd: 0.02,
      premium_requested: false,
      premium_enabled: false,
      iterations: 1,
      execution_seconds: 10,
      context_tokens: 1_000,
    },
  );
  assert.equal(spendVerdict.decision, 'block');

  // Status still works through both gates.
  assert.equal((await admitIntake(sql, { read_only: true, description: '/status' })).admitted, true);
  assert.equal(
    evaluateBudget(
      { month_spent_usd: 15, day_spent_usd: 1, running_expensive_jobs: 0, emergency_stopped: true },
      readOnlyRequest(),
    ).decision,
    'allow',
  );
});
