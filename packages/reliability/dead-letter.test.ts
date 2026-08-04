import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { EventEnvelope } from '../contracts/events.ts';
import type { SqlClient } from '../contracts/sql.ts';
import { createSqliteClient } from './sqlite-client.ts';
import {
  countByStatus,
  enqueueDeadLetter,
  findDeadLetterByKey,
  getDeadLetter,
  initDeadLetterStore,
  listDeadLetters,
  MAX_REQUEUE_ATTEMPTS,
  quarantineDeadLetter,
  requeueDeadLetter,
} from './dead-letter.ts';
import { manualClock, sequentialIds } from './fakes.ts';

function fixture(): {
  readonly sql: SqlClient;
  readonly deps: { clock: () => number; newId: () => string };
  readonly clock: ReturnType<typeof manualClock>;
} {
  const sql = createSqliteClient(':memory:');
  initDeadLetterStore(sql);
  const clock = manualClock(1_700_000_000_000);
  return { sql, deps: { clock: clock.now, newId: sequentialIds('dl') }, clock };
}

function event(key: string, taskId: string | null = 'task-1'): EventEnvelope<{ goal: string }> {
  return Object.freeze({
    id: `evt-${key}`,
    type: 'task.result' as const,
    idempotency_key: key,
    task_id: taskId,
    actor: 'worker.hermes',
    occurred_at: '2026-08-04T00:00:00.000Z',
    payload: { goal: 'summarise the inbox' },
  });
}

test('enqueue stores the full payload, attempt count and reason', (t) => {
  const f = fixture();
  t.after(() => f.sql.close());

  const res = enqueueDeadLetter(
    f.sql,
    { event: event('k-1'), attempts: 4, reason: 'provider unavailable after 4 attempts' },
    f.deps,
  );

  assert.equal(res.created, true);
  assert.equal(res.row.status, 'dead');
  assert.equal(res.row.attempts, 4);
  assert.equal(res.row.task_id, 'task-1');
  assert.equal(res.row.event_id, 'evt-k-1');
  assert.equal(res.row.event_type, 'task.result');
  assert.equal(res.row.reason, 'provider unavailable after 4 attempts');
  assert.deepEqual(JSON.parse(res.row.payload_json), { goal: 'summarise the inbox' });
  assert.equal(res.row.requeue_count, 0);
});

test('is idempotent on idempotency_key: a replayed failure creates no duplicate', (t) => {
  const f = fixture();
  t.after(() => f.sql.close());

  const first = enqueueDeadLetter(
    f.sql,
    { event: event('replay-me'), attempts: 3, reason: 'timeout' },
    f.deps,
  );
  f.clock.advance(60_000);
  const second = enqueueDeadLetter(
    f.sql,
    { event: event('replay-me'), attempts: 5, reason: 'timeout again' },
    f.deps,
  );

  assert.equal(first.created, true);
  assert.equal(second.created, false);
  assert.equal(second.row.id, first.row.id, 'same row is reused');
  assert.match(second.reason, /duplicate replay of idempotency_key "replay-me"/);
  assert.equal(listDeadLetters(f.sql).length, 1, 'exactly one dead letter exists');
  assert.equal(second.row.attempts, 5, 'highest observed attempt count is kept');
  assert.equal(second.row.reason, 'timeout', 'original failure reason is preserved');
  assert.notEqual(second.row.updated_at, first.row.updated_at);
});

test('a burst of ten identical replays still yields one dead letter', (t) => {
  const f = fixture();
  t.after(() => f.sql.close());
  for (let i = 0; i < 10; i += 1) {
    enqueueDeadLetter(f.sql, { event: event('storm'), attempts: i + 1, reason: 'flap' }, f.deps);
  }
  assert.equal(listDeadLetters(f.sql).length, 1);
  const row = findDeadLetterByKey(f.sql, 'storm');
  assert.equal(row?.attempts, 10);
});

test('distinct idempotency keys create distinct dead letters', (t) => {
  const f = fixture();
  t.after(() => f.sql.close());
  enqueueDeadLetter(f.sql, { event: event('a'), attempts: 1, reason: 'r' }, f.deps);
  enqueueDeadLetter(f.sql, { event: event('b'), attempts: 1, reason: 'r' }, f.deps);
  assert.equal(listDeadLetters(f.sql).length, 2);
  assert.deepEqual(countByStatus(f.sql), { dead: 2 });
});

test('requeue path: requeue twice, then the third attempt quarantines', (t) => {
  const f = fixture();
  t.after(() => f.sql.close());
  const created = enqueueDeadLetter(
    f.sql,
    { event: event('loopy'), attempts: 3, reason: 'worker crashed' },
    f.deps,
  );
  const id = created.row.id;

  const r1 = requeueDeadLetter(f.sql, id, f.deps);
  assert.equal(r1.requeued, true);
  assert.equal(r1.row?.status, 'requeued');
  assert.equal(r1.row?.requeue_count, 1);
  assert.deepEqual(r1.replay, { type: 'task.result', payload: { goal: 'summarise the inbox' } });

  const r2 = requeueDeadLetter(f.sql, id, f.deps);
  assert.equal(r2.requeued, true);
  assert.equal(r2.row?.requeue_count, MAX_REQUEUE_ATTEMPTS);

  const r3 = requeueDeadLetter(f.sql, id, f.deps);
  assert.equal(r3.requeued, false);
  assert.equal(r3.replay, null);
  assert.equal(r3.row?.status, 'quarantined');
  assert.match(r3.reason, /requeue limit 2 reached/);
  assert.match(r3.row?.reason ?? '', /auto-quarantined after 2 requeues/);
});

test('a quarantined letter cannot be requeued again', (t) => {
  const f = fixture();
  t.after(() => f.sql.close());
  const created = enqueueDeadLetter(f.sql, { event: event('q'), attempts: 2, reason: 'bad' }, f.deps);
  quarantineDeadLetter(f.sql, created.row.id, 'operator quarantined pending investigation', f.deps);

  const res = requeueDeadLetter(f.sql, created.row.id, f.deps);
  assert.equal(res.requeued, false);
  assert.match(res.reason, /is quarantined; operator action required/);
  assert.equal(getDeadLetter(f.sql, created.row.id)?.status, 'quarantined');
});

test('explicit quarantine records the operator reason', (t) => {
  const f = fixture();
  t.after(() => f.sql.close());
  const created = enqueueDeadLetter(f.sql, { event: event('x'), attempts: 1, reason: 'r' }, f.deps);
  const res = quarantineDeadLetter(f.sql, created.row.id, 'poison payload', f.deps);
  assert.equal(res.quarantined, true);
  assert.equal(res.row?.reason, 'poison payload');
  assert.deepEqual(countByStatus(f.sql), { quarantined: 1 });
});

test('missing ids are reported, not thrown', (t) => {
  const f = fixture();
  t.after(() => f.sql.close());
  assert.equal(requeueDeadLetter(f.sql, 'nope', f.deps).requeued, false);
  assert.equal(quarantineDeadLetter(f.sql, 'nope', 'x', f.deps).quarantined, false);
  assert.equal(getDeadLetter(f.sql, 'nope'), undefined);
});

test('list filters by status and honours the limit', (t) => {
  const f = fixture();
  t.after(() => f.sql.close());
  for (const k of ['k1', 'k2', 'k3']) {
    f.clock.advance(1_000);
    enqueueDeadLetter(f.sql, { event: event(k), attempts: 1, reason: 'r' }, f.deps);
  }
  const all = listDeadLetters(f.sql);
  assert.equal(all.length, 3);
  requeueDeadLetter(f.sql, all[0]?.id as string, f.deps);
  assert.equal(listDeadLetters(f.sql, { status: 'dead' }).length, 2);
  assert.equal(listDeadLetters(f.sql, { status: 'requeued' }).length, 1);
  assert.equal(listDeadLetters(f.sql, { limit: 2 }).length, 2);
});

test('dead letters survive a database reopen', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mk-dl-'));
  const path = join(dir, 'reliability.sqlite');
  const first = createSqliteClient(path);
  initDeadLetterStore(first);
  const clock = manualClock(1_700_000_000_000);
  enqueueDeadLetter(
    first,
    { event: event('durable'), attempts: 2, reason: 'persisted' },
    { clock: clock.now, newId: sequentialIds('dl') },
  );
  first.close();

  const second = createSqliteClient(path);
  t.after(() => {
    second.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const row = findDeadLetterByKey(second, 'durable');
  assert.equal(row?.attempts, 2);
  assert.equal(row?.reason, 'persisted');
});
