/**
 * C5 Data Reliability suite.
 *
 * These tests exist to prove durability claims rather than assert them:
 * restart recovery on a real file, transaction rollback leaving zero partial rows,
 * duplicate event replay being a genuine no-op, dead-letter quarantine, and a
 * backup/restore round trip verified by row counts AND a content checksum.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { canonicalHash } from './canonical-json.ts';
import { fixedClock, uuidSource } from './clock.ts';
import { DeadLetterQueue } from './dead-letter.ts';
import { appendEvent, countRows, getEventByIdempotencyKey, listEventsForTask } from './event-store.ts';
import { IntegrationService } from './integration-service.ts';
import { migrate } from './migrate.ts';
import { SqliteClient } from './sql/sqlite-client.ts';
import { TaskService } from './task-service.ts';
import { createFileHarness, createHarness, taskInput, TEST_EPOCH } from './test-support.ts';

const AUDITED_TABLES = [
  'tasks',
  'task_events',
  'approvals',
  'audit_log',
  'cost_ledger',
  'memory_records',
  'integrations',
  'dead_letters',
] as const;

/**
 * A content fingerprint of the whole database: every row of every audited table,
 * ordered deterministically, hashed canonically. Two databases with the same
 * fingerprint hold the same data.
 */
function databaseFingerprint(client: SqliteClient): string {
  const snapshot = AUDITED_TABLES.map((table) => ({
    table,
    rows: client
      .all<Record<string, unknown>>(`SELECT * FROM ${table}`)
      .map((row) => Object.fromEntries(Object.entries(row).sort(([a], [b]) => a.localeCompare(b))))
      .map((row) => JSON.stringify(row))
      .sort(),
  }));
  return canonicalHash(snapshot);
}

function rowCounts(client: SqliteClient): Record<string, number> {
  return Object.fromEntries(AUDITED_TABLES.map((table) => [table, countRows(client, table)]));
}

test('a duplicate event replay is a no-op: no second event row and no second audit row', () => {
  // Arrange
  const harness = createHarness();
  const tasks = new TaskService({ client: harness.client, clock: harness.clock, ids: harness.ids });
  const task = tasks.createTask(taskInput() as never);
  const envelope = {
    type: 'task.result' as const,
    idempotency_key: 'n8n:webhook:delivery-77',
    task_id: task.id,
    actor: 'n8n',
    payload: { ok: true },
    summary: 'result delivered by n8n',
  };

  // Act
  const first = appendEvent(harness.client, envelope, harness.clock, harness.ids);
  const second = appendEvent(harness.client, envelope, harness.clock, harness.ids);

  // Assert
  assert.equal(first.inserted, true);
  assert.equal(second.inserted, false);
  assert.equal(second.event.id, first.event.id, 'the replay must return the stored envelope');
  assert.equal(countRows(harness.client, 'task_events'), 2, 'task.received plus one result event');
  assert.equal(countRows(harness.client, 'audit_log'), 2);
  assert.deepEqual(getEventByIdempotencyKey(harness.client, envelope.idempotency_key)?.payload, {
    ok: true,
  });
  harness.dispose();
});

test('a throw inside a transaction leaves NO partial rows from that transaction', () => {
  // Arrange
  const harness = createHarness();
  const tasks = new TaskService({ client: harness.client, clock: harness.clock, ids: harness.ids });
  const task = tasks.createTask(taskInput() as never);
  const before = rowCounts(harness.client);

  // Act: a realistic composite unit of work that fails on its last step.
  assert.throws(
    () =>
      harness.client.transaction(() => {
        tasks.transition(task.id, 'validated', { actor: 'validator' });
        tasks.recordCost(task.id, {
          alias: 'mk-routine',
          real_model: 'routine-v3',
          provider: 'deepseek',
          tokens_in: 100,
          tokens_out: 50,
          usd: 0.004,
        });
        appendEvent(
          harness.client,
          {
            type: 'task.result',
            idempotency_key: 'partial:1',
            task_id: task.id,
            actor: 'worker',
            payload: {},
            summary: 'about to fail',
          },
          harness.clock,
          harness.ids,
        );
        throw new Error('worker crashed after doing real work');
      }),
    /worker crashed/,
  );

  // Assert
  assert.deepEqual(rowCounts(harness.client), before);
  assert.equal(tasks.getTask(task.id)?.state, 'received', 'the state change must be gone');
  assert.equal(tasks.getTask(task.id)?.spent_usd, 0, 'the cost increment must be gone');
  assert.equal(getEventByIdempotencyKey(harness.client, 'partial:1'), undefined);
  harness.dispose();
});

test('an idempotency-key collision inside a transaction rolls the whole unit back', () => {
  // Arrange
  const harness = createHarness();
  const tasks = new TaskService({ client: harness.client, clock: harness.clock, ids: harness.ids });
  const task = tasks.createTask(taskInput() as never);
  const before = rowCounts(harness.client);

  // Act: reuse the createTask event key, which is UNIQUE.
  assert.throws(() =>
    harness.client.transaction(() => {
      tasks.transition(task.id, 'validated', { actor: 'validator' });
      harness.client.run(
        'INSERT INTO task_events (id, type, idempotency_key, task_id, actor, occurred_at, payload) VALUES (?,?,?,?,?,?,?)',
        [
          'dup-1',
          'task.received',
          `task.received:${task.idempotency_key}`,
          task.id,
          'attacker',
          TEST_EPOCH,
          '{}',
        ],
      );
    }),
  );

  // Assert
  assert.deepEqual(rowCounts(harness.client), before);
  assert.equal(tasks.getTask(task.id)?.state, 'received');
  harness.dispose();
});

test('restart recovery: an in-flight task is readable in its last persisted state after reopen', () => {
  // Arrange
  const harness = createFileHarness('restart');
  const file = harness.file as string;
  const tasks = new TaskService({ client: harness.client, clock: harness.clock, ids: harness.ids });
  const task = tasks.createTask(taskInput({ idempotency_key: 'tg:update:restart' }) as never);
  tasks.transition(task.id, 'validated', { actor: 'validator' });
  tasks.transition(task.id, 'planned', { actor: 'planner' });
  tasks.transition(task.id, 'queued', { actor: 'scheduler' });
  tasks.transition(task.id, 'running', { actor: 'worker-a' });
  tasks.recordCost(task.id, {
    alias: 'mk-research',
    real_model: 'research-v1',
    provider: 'dashscope',
    tokens_in: 5000,
    tokens_out: 800,
    usd: 0.031,
  });
  const expectedFingerprint = databaseFingerprint(harness.client);
  const expectedCounts = rowCounts(harness.client);

  // Act: simulate a hard process restart -- close the handle, reopen the same file.
  harness.client.close();
  const reopened = new SqliteClient({ location: file });
  const recovered = migrate(reopened, { dialect: 'sqlite' });
  const afterRestart = new TaskService({
    client: reopened,
    clock: fixedClock(TEST_EPOCH),
    ids: uuidSource,
  });
  const recoveredTask = afterRestart.getTask(task.id);

  // Assert
  assert.equal(recovered.applied, false, 'migrate on a warm database must be a no-op');
  assert.equal(recoveredTask?.state, 'running', 'the in-flight state must have survived');
  assert.equal(recoveredTask?.iterations, 1);
  assert.ok(Math.abs((recoveredTask?.spent_usd ?? 0) - 0.031) < 1e-9);
  assert.equal(listEventsForTask(reopened, task.id).length, 6);
  assert.deepEqual(rowCounts(reopened), expectedCounts);
  assert.equal(databaseFingerprint(reopened), expectedFingerprint);

  // And the recovered task can still be advanced legally.
  const resumed = afterRestart.transition(task.id, 'validating', { actor: 'worker-a' });
  assert.equal(resumed.task.state, 'validating');

  reopened.close();
  harness.dispose();
});

test('backup and restore round trip: the copy has identical row counts and checksum', () => {
  // Arrange
  const harness = createFileHarness('backup');
  const file = harness.file as string;
  const dir = harness.dir as string;
  const tasks = new TaskService({ client: harness.client, clock: harness.clock, ids: harness.ids });
  const integrations = new IntegrationService({ client: harness.client, clock: harness.clock });
  const dlq = new DeadLetterQueue({ client: harness.client, clock: harness.clock, ids: harness.ids });

  for (let i = 0; i < 5; i += 1) {
    const task = tasks.createTask(taskInput({ idempotency_key: `tg:update:${i}` }) as never);
    tasks.transition(task.id, 'validated', { actor: 'validator' });
    tasks.recordCost(task.id, {
      alias: 'mk-fast',
      real_model: 'fast-v2',
      provider: 'minimax',
      tokens_in: 10 * i,
      tokens_out: 5 * i,
      usd: 0.001 * i,
    });
    if (i % 2 === 0) {
      dlq.quarantine({
        event: { id: `evt-${i}`, type: 'task.result', task_id: task.id, payload: { i } },
        failureReason: 'downstream returned 503',
        attempts: 3,
      });
    }
  }
  integrations.record('telegram-bot', {
    ui_status: 'present',
    backend_status: 'present',
    credential_status: 'present',
    verified_local: true,
    verified_staging: false,
    verified_production: false,
  });

  const originalCounts = rowCounts(harness.client);
  const originalFingerprint = databaseFingerprint(harness.client);

  // Act: a cold backup -- close, copy the single file, reopen the copy.
  harness.client.close();
  const backupPath = path.join(dir, 'backup.sqlite');
  copyFileSync(file, backupPath);
  const restored = new SqliteClient({ location: backupPath });

  // Assert
  assert.ok(statSync(backupPath).size > 0, 'the backup file must not be empty');
  assert.deepEqual(rowCounts(restored), originalCounts);
  assert.equal(databaseFingerprint(restored), originalFingerprint);
  assert.equal(originalCounts.tasks, 5);
  assert.equal(originalCounts.dead_letters, 3);
  assert.equal(migrate(restored, { dialect: 'sqlite' }).applied, false);

  // The restored database is writable and still enforces its constraints.
  const restoredTasks = new TaskService({
    client: restored,
    clock: fixedClock(TEST_EPOCH),
    ids: uuidSource,
  });
  const replay = restoredTasks.createTask(taskInput({ idempotency_key: 'tg:update:0' }) as never);
  assert.equal(rowCounts(restored).tasks, 5, 'the restored database keeps its idempotency guarantee');
  assert.equal(replay.idempotency_key, 'tg:update:0');

  restored.close();
  harness.dispose();
});

test('a mutated backup produces a different fingerprint, proving the checksum is meaningful', () => {
  // Arrange
  const harness = createFileHarness('fingerprint');
  const tasks = new TaskService({ client: harness.client, clock: harness.clock, ids: harness.ids });
  tasks.createTask(taskInput() as never);
  const before = databaseFingerprint(harness.client);

  // Act
  tasks.createTask(taskInput({ idempotency_key: 'tg:update:2' }) as never);
  const after = databaseFingerprint(harness.client);

  // Assert
  assert.notEqual(before, after);
  harness.dispose();
});

test('a failed event is quarantined with its payload, reason and attempt count', () => {
  // Arrange
  const harness = createHarness();
  const tasks = new TaskService({ client: harness.client, clock: harness.clock, ids: harness.ids });
  const task = tasks.createTask(taskInput() as never);
  const dlq = new DeadLetterQueue({ client: harness.client, clock: harness.clock, ids: harness.ids });

  // Act
  const quarantined = dlq.quarantine({
    event: { id: 'evt-1', type: 'model.call', task_id: task.id, payload: { alias: 'mk-code', attempt: 3 } },
    failureReason: 'provider timeout after 3 attempts',
    attempts: 3,
  });

  // Assert
  assert.equal(quarantined.failure_reason, 'provider timeout after 3 attempts');
  assert.equal(quarantined.attempts, 3);
  assert.deepEqual(quarantined.payload, { alias: 'mk-code', attempt: 3 });
  assert.equal(dlq.listUnresolved().length, 1);
  assert.equal(dlq.resolve(quarantined.id)?.resolved_at !== null, true);
  assert.equal(dlq.listUnresolved().length, 0, 'a resolved letter leaves the queue');
  assert.equal(countRows(harness.client, 'dead_letters'), 1, 'but the evidence row remains');
  harness.dispose();
});

test('quarantining with fewer than one attempt is refused', () => {
  // Arrange
  const harness = createHarness();
  const dlq = new DeadLetterQueue({ client: harness.client, clock: harness.clock, ids: harness.ids });

  // Act / Assert
  assert.throws(
    () =>
      dlq.quarantine({
        event: { id: 'e', type: 'model.call', task_id: null, payload: {} },
        failureReason: 'x',
        attempts: 0,
      }),
    RangeError,
  );
  harness.dispose();
});

test('an audit row cannot be orphaned: deleting a referenced task is refused', () => {
  // Arrange
  const harness = createHarness();
  const tasks = new TaskService({ client: harness.client, clock: harness.clock, ids: harness.ids });
  const task = tasks.createTask(taskInput() as never);

  // Act / Assert: audit_log uses ON DELETE RESTRICT, so audit history cannot be
  // destroyed by removing the task it describes.
  assert.throws(
    () => harness.client.run('DELETE FROM tasks WHERE id = ?', [task.id]),
    /FOREIGN KEY constraint failed/,
  );
  assert.equal(countRows(harness.client, 'audit_log'), 1);
  harness.dispose();
});

test('the integration matrix refuses to claim more than the evidence supports', () => {
  // Arrange
  const harness = createHarness();
  const integrations = new IntegrationService({ client: harness.client, clock: harness.clock });

  // Act
  const uiOnly = integrations.record('gmail-panel', {
    ui_status: 'present',
    backend_status: 'absent',
    credential_status: 'absent',
    verified_local: false,
    verified_staging: false,
    verified_production: false,
  });
  const blocked = integrations.record('whatsapp-send', {
    ui_status: 'present',
    backend_status: 'present',
    credential_status: 'absent',
    verified_local: false,
    verified_staging: false,
    verified_production: false,
  });
  const verified = integrations.record('task-service', {
    ui_status: 'present',
    backend_status: 'present',
    credential_status: 'present',
    verified_local: true,
    verified_staging: true,
    verified_production: true,
  });

  // Assert
  assert.equal(uiOnly.classification, 'ui_only');
  assert.equal(blocked.classification, 'blocked_credentials');
  assert.equal(verified.classification, 'production_verified');
  assert.deepEqual(
    integrations.listUnverified().map((r) => r.component).sort(),
    ['gmail-panel', 'whatsapp-send'],
  );
  harness.dispose();
});
