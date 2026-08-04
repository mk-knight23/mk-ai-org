import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { EVENT_TYPES } from '../contracts/events.ts';
import type { SqlClient } from '../contracts/sql.ts';
import { createSqliteClient } from './sqlite-client.ts';
import {
  admitIntake,
  CANCELLABLE_STATES,
  engageEmergencyStop,
  initEmergencyStop,
  isStopped,
  listCancellationMarks,
  readStopFlag,
  resumeFromEmergencyStop,
  shouldMarkForCancellation,
} from './emergency-stop.ts';
import type { InFlightTask } from './emergency-stop.ts';
import { manualClock, sequentialIds } from './fakes.ts';

const IN_FLIGHT: readonly InFlightTask[] = Object.freeze([
  { task_id: 'task-critical', risk: 'critical', state: 'running' },
  { task_id: 'task-high', risk: 'high', state: 'queued' },
  { task_id: 'task-low', risk: 'low', state: 'running' },
  { task_id: 'task-medium', risk: 'medium', state: 'running' },
  { task_id: 'task-high-done', risk: 'high', state: 'completed' },
]);

function fixture(sql?: SqlClient): {
  readonly sql: SqlClient;
  readonly deps: { clock: () => number; newId: () => string };
  readonly clock: ReturnType<typeof manualClock>;
} {
  const client = sql ?? createSqliteClient(':memory:');
  initEmergencyStop(client);
  const clock = manualClock(1_700_000_000_000);
  return { sql: client, deps: { clock: clock.now, newId: sequentialIds('evt') }, clock };
}

test('intake is open before any stop is engaged', (t) => {
  const f = fixture();
  t.after(() => f.sql.close());
  assert.equal(isStopped(f.sql), false);
  assert.equal(admitIntake(f.sql, { read_only: false, description: 'new task' }).admitted, true);
  assert.deepEqual(readStopFlag(f.sql), {
    stopped: false,
    actor: null,
    reason: null,
    updated_at: null,
  });
});

test('only risky, still-cancellable in-flight work is marked', () => {
  assert.equal(shouldMarkForCancellation({ task_id: 'a', risk: 'critical', state: 'running' }), true);
  assert.equal(shouldMarkForCancellation({ task_id: 'b', risk: 'high', state: 'queued' }), true);
  assert.equal(shouldMarkForCancellation({ task_id: 'c', risk: 'low', state: 'running' }), false);
  assert.equal(shouldMarkForCancellation({ task_id: 'd', risk: 'high', state: 'completed' }), false);
  assert.ok(CANCELLABLE_STATES.includes('running'));
  assert.equal(CANCELLABLE_STATES.includes('completed'), false);
});

test('stop refuses new intake, still serves reads, and marks risky work', (t) => {
  const f = fixture();
  t.after(() => f.sql.close());

  const res = engageEmergencyStop(
    f.sql,
    { actor: 'telegram:operator', reason: 'runaway spend suspected', in_flight: IN_FLIGHT },
    f.deps,
  );

  assert.equal(res.already_stopped, false);
  assert.equal(res.flag.stopped, true);
  assert.equal(res.flag.actor, 'telegram:operator');
  assert.deepEqual([...res.marked_for_cancellation], ['task-critical', 'task-high']);

  // New spending work is refused with a diagnosable reason.
  const refused = admitIntake(f.sql, { read_only: false, description: 'research the market' });
  assert.equal(refused.admitted, false);
  assert.match(refused.reason, /emergency stop engaged by telegram:operator/);
  assert.match(refused.reason, /runaway spend suspected/);

  // /status-style reads still work.
  const read = admitIntake(f.sql, { read_only: true, description: '/status' });
  assert.equal(read.admitted, true);
  assert.match(read.reason, /read-only request "\/status" still served/);

  const marks = listCancellationMarks(f.sql, 'marked');
  assert.deepEqual(marks.map((m) => m.task_id), ['task-critical', 'task-high']);
  assert.match(marks[0]?.reason ?? '', /emergency stop: runaway spend suspected/);
});

test('emergency.stop event matches the frozen envelope contract', (t) => {
  const f = fixture();
  t.after(() => f.sql.close());
  const res = engageEmergencyStop(
    f.sql,
    { actor: 'telegram:operator', reason: 'manual halt', in_flight: IN_FLIGHT },
    f.deps,
  );

  assert.ok(EVENT_TYPES.includes(res.event.type));
  assert.equal(res.event.type, 'emergency.stop');
  assert.equal(res.event.id, 'evt-1');
  assert.equal(res.event.actor, 'telegram:operator');
  assert.equal(res.event.task_id, null);
  assert.equal(res.event.occurred_at, new Date(1_700_000_000_000).toISOString());
  assert.equal(res.event.payload.reason, 'manual halt');
  assert.deepEqual([...res.event.payload.marked_for_cancellation], ['task-critical', 'task-high']);
});

test('engaging twice is safe and reports already_stopped', (t) => {
  const f = fixture();
  t.after(() => f.sql.close());
  engageEmergencyStop(f.sql, { actor: 'op', reason: 'first', in_flight: IN_FLIGHT }, f.deps);
  f.clock.advance(1_000);
  const second = engageEmergencyStop(
    f.sql,
    { actor: 'op', reason: 'second', in_flight: IN_FLIGHT },
    f.deps,
  );
  assert.equal(second.already_stopped, true);
  assert.equal(readStopFlag(f.sql).reason, 'second');
  assert.equal(listCancellationMarks(f.sql, 'marked').length, 2, 'marks are upserted, not duplicated');
});

test('resume restores intake, releases marks and emits emergency.resume', (t) => {
  const f = fixture();
  t.after(() => f.sql.close());
  engageEmergencyStop(f.sql, { actor: 'op', reason: 'halt', in_flight: IN_FLIGHT }, f.deps);
  f.clock.advance(5_000);

  const res = resumeFromEmergencyStop(f.sql, { actor: 'op', reason: 'root cause fixed' }, f.deps);

  assert.equal(res.resumed, true);
  assert.equal(res.flag.stopped, false);
  assert.deepEqual([...res.released], ['task-critical', 'task-high']);
  assert.equal(res.event.type, 'emergency.resume');
  assert.ok(EVENT_TYPES.includes(res.event.type));
  assert.equal(res.event.payload.reason, 'root cause fixed');

  assert.equal(isStopped(f.sql), false);
  assert.equal(admitIntake(f.sql, { read_only: false, description: 'new task' }).admitted, true);
  assert.equal(listCancellationMarks(f.sql, 'marked').length, 0);
  assert.equal(listCancellationMarks(f.sql, 'released').length, 2);
});

test('resume on an already-running system reports resumed=false', (t) => {
  const f = fixture();
  t.after(() => f.sql.close());
  const res = resumeFromEmergencyStop(f.sql, { actor: 'op', reason: 'noop' }, f.deps);
  assert.equal(res.resumed, false);
  assert.equal(res.flag.stopped, false);
});

test('FULL CYCLE: stop -> process restart -> status readable -> resume', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mk-estop-'));
  const path = join(dir, 'reliability.sqlite');
  const clock = manualClock(1_700_000_000_000);
  const deps = { clock: clock.now, newId: sequentialIds('evt') };

  // --- process 1: engage the stop, then "crash" (close the database) ---
  const p1 = createSqliteClient(path);
  initEmergencyStop(p1);
  engageEmergencyStop(
    p1,
    { actor: 'telegram:operator', reason: 'budget alarm', in_flight: IN_FLIGHT },
    deps,
  );
  assert.equal(isStopped(p1), true);
  p1.close();

  // --- process 2: fresh process, nothing in memory ---
  const p2 = createSqliteClient(path);
  initEmergencyStop(p2);
  t.after(() => {
    p2.close();
    rmSync(dir, { recursive: true, force: true });
  });

  assert.equal(isStopped(p2), true, 'the stop flag survived the restart');
  const flag = readStopFlag(p2);
  assert.equal(flag.actor, 'telegram:operator');
  assert.equal(flag.reason, 'budget alarm');

  // Intake still refused after the restart.
  assert.equal(admitIntake(p2, { read_only: false, description: 'new task' }).admitted, false);
  // Status still readable after the restart.
  assert.equal(admitIntake(p2, { read_only: true, description: '/status' }).admitted, true);
  // Cancellation marks survived too.
  assert.deepEqual(
    listCancellationMarks(p2, 'marked').map((m) => m.task_id),
    ['task-critical', 'task-high'],
  );

  // --- controlled resume from the new process ---
  clock.advance(60_000);
  const resumed = resumeFromEmergencyStop(p2, { actor: 'telegram:operator', reason: 'cleared' }, deps);
  assert.equal(resumed.resumed, true);
  assert.equal(isStopped(p2), false);
  assert.equal(admitIntake(p2, { read_only: false, description: 'new task' }).admitted, true);

  // --- process 3: the resume is durable as well ---
  p2.close();
  const p3 = createSqliteClient(path);
  t.after(() => p3.close());
  assert.equal(isStopped(p3), false, 'the resume survived a second restart');
});
