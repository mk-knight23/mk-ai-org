import test from 'node:test';
import assert from 'node:assert/strict';

import { EVENT_TYPES } from '../contracts/events.ts';
import { MAX_RESTART_ATTEMPTS, recoverComponent, RESTART_RETRY_CONFIG } from './supervisor.ts';
import type { RecoveryDeps } from './supervisor.ts';
import { manualClock, recordingTimer, sequentialIds } from './fakes.ts';

interface Harness {
  readonly deps: RecoveryDeps;
  readonly restarts: () => number;
  readonly probes: () => number;
  readonly delays: readonly number[];
}

function harness(
  over: {
    /** Probe returns true from this attempt onwards. 0 means never. */
    readonly healthyFromAttempt?: number;
    readonly restartThrows?: boolean;
    /** Exact error the restart effect rejects with. Overrides restartThrows. */
    readonly restartError?: Error;
  } = {},
): Harness {
  const clock = manualClock(1_700_000_000_000);
  const timer = recordingTimer(clock);
  let restarts = 0;
  let probes = 0;

  const deps: RecoveryDeps = {
    clock: clock.now,
    timer: timer.factory,
    jitter: () => 0.5,
    restart: async () => {
      restarts += 1;
      if (over.restartError !== undefined) throw over.restartError;
      if (over.restartThrows === true) throw new Error('container runtime refused to start');
    },
    probe: async () => {
      probes += 1;
      const from = over.healthyFromAttempt ?? 0;
      return from !== 0 && restarts >= from;
    },
    newId: sequentialIds('evt'),
  };
  return { deps, restarts: () => restarts, probes: () => probes, delays: timer.delays };
}

/** Builds an error the retry classifier will place in a specific class. */
function classified(message: string, cls: string): Error {
  const err = new Error(message) as Error & { failure_class: string };
  err.failure_class = cls;
  return err;
}

test('a healthy component is never restarted', async () => {
  const h = harness();
  const out = await recoverComponent('n8n', { alreadyHealthy: true, detail: 'ok' }, h.deps);

  assert.equal(out.kind, 'skipped');
  assert.equal(out.attempts, 0);
  assert.equal(h.restarts(), 0);
  assert.equal(out.event, null);
  assert.match(out.reason, /is healthy; no restart attempted/);
});

test('component crash -> bounded restart -> recovery on the 2nd attempt', async () => {
  const h = harness({ healthyFromAttempt: 2 });
  const out = await recoverComponent(
    'litellm',
    { alreadyHealthy: false, detail: 'HTTP 502 from health endpoint' },
    h.deps,
  );

  assert.equal(out.kind, 'recovered');
  assert.equal(out.attempts, 2);
  assert.equal(h.restarts(), 2);
  assert.ok(h.restarts() <= MAX_RESTART_ATTEMPTS, 'restarts stay inside the cap');
  assert.equal(out.event?.type, 'incident.closed');
  assert.ok(EVENT_TYPES.includes(out.event?.type ?? 'health.check'));
  assert.equal(out.event?.actor, 'reliability.supervisor');
  assert.deepEqual([...out.delays], [2_000], 'one backoff wait between the two attempts');
});

test('component crash -> restarts exhausted -> ESCALATION via incident.opened', async () => {
  const h = harness({ healthyFromAttempt: 0 }); // never becomes healthy
  const out = await recoverComponent(
    'postgres',
    { alreadyHealthy: false, detail: 'connection refused' },
    h.deps,
  );

  assert.equal(out.kind, 'escalated');
  assert.equal(out.attempts, MAX_RESTART_ATTEMPTS);
  assert.equal(h.restarts(), MAX_RESTART_ATTEMPTS, 'restart loop is bounded, not infinite');
  assert.match(out.reason, /not recovered after 3 restart attempt\(s\)/);
  assert.match(out.reason, /escalating to operator/);

  assert.equal(out.event?.type, 'incident.opened');
  const payload = out.event?.payload as Record<string, unknown>;
  assert.equal(payload.component, 'postgres');
  assert.equal(payload.restart_attempts, MAX_RESTART_ATTEMPTS);
  assert.equal(payload.restart_cap, MAX_RESTART_ATTEMPTS);
  assert.equal(payload.stop_reason, 'attempts_exhausted');
  assert.equal(payload.trigger, 'connection refused');
  assert.match(String(payload.escalation), /operator action required/);
});

test('restart backoff follows the configured sequence and never sleeps for real', async () => {
  const h = harness({ healthyFromAttempt: 0 });
  const out = await recoverComponent('openclaw', { alreadyHealthy: false, detail: 'down' }, h.deps);
  // base 2000, factor 3 => waits of 2000 and 6000 between three attempts.
  assert.deepEqual([...out.delays], [2_000, 6_000]);
  assert.equal(RESTART_RETRY_CONFIG.max_attempts, MAX_RESTART_ATTEMPTS);
});

test('a restart that throws still escalates rather than looping forever', async () => {
  const h = harness({ restartThrows: true });
  const out = await recoverComponent('task-service', { alreadyHealthy: false, detail: 'crashed' }, h.deps);

  assert.equal(out.kind, 'escalated');
  assert.equal(h.restarts(), MAX_RESTART_ATTEMPTS);
  assert.equal(h.probes(), 0, 'a failed restart is not probed');
  assert.equal(out.event?.type, 'incident.opened');
});

test('a restart failing with a NON-retryable class is not retried', async () => {
  // The gap this closes: every existing restart-failure test throws something the
  // classifier calls retryable, so nothing proved the other branch. If the container
  // runtime refuses for an auth reason, restarting it twice more cannot help — it burns
  // the restart budget and delays the escalation the operator actually needs.
  const h = harness({ restartError: classified('unauthorized: orchestrator token rejected', 'auth') });
  const out = await recoverComponent(
    'openclaw',
    { alreadyHealthy: false, detail: 'container exited' },
    h.deps,
  );

  assert.equal(h.restarts(), 1, 'a non-retryable restart failure was retried');
  assert.ok(h.restarts() < MAX_RESTART_ATTEMPTS);
  assert.deepEqual([...h.delays], [], 'a non-retryable failure still slept for backoff');
  assert.equal(h.probes(), 0, 'a failed restart was probed anyway');

  // It still escalates — refusing to retry must not mean refusing to tell anyone.
  assert.equal(out.kind, 'escalated');
  assert.equal(out.attempts, 1);
  assert.equal(out.event?.type, 'incident.opened');
  const payload = out.event?.payload as Record<string, unknown>;
  assert.equal(payload.stop_reason, 'non_retryable');
  assert.equal(payload.restart_attempts, 1);
  assert.equal(payload.restart_cap, MAX_RESTART_ATTEMPTS);
  // The reason must not imply the cap was reached.
  assert.match(out.reason, /not recovered after 1 restart attempt\(s\)/);
  assert.match(out.reason, /stop reason "non_retryable"/);
});

test('outcomes are frozen', async () => {
  const h = harness({ healthyFromAttempt: 1 });
  const out = await recoverComponent('n8n', { alreadyHealthy: false, detail: 'x' }, h.deps);
  assert.throws(() => {
    (out as { kind: string }).kind = 'skipped';
  }, TypeError);
});
