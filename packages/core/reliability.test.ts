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
import { AsyncSqliteClient } from './sql/async-sqlite-client.ts';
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
async function databaseFingerprint(client: AsyncSqliteClient): Promise<string> {
  const snapshot: { table: string; rows: string[] }[] = [];
  for (const table of AUDITED_TABLES) {
    const rows = await client.all<Record<string, unknown>>(`SELECT * FROM ${table}`);
    snapshot.push({
      table,
      rows: rows
        .map((row) => Object.fromEntries(Object.entries(row).sort(([a], [b]) => a.localeCompare(b))))
        .map((row) => JSON.stringify(row))
        .sort(),
    });
  }
  return canonicalHash(snapshot);
}

async function rowCounts(client: AsyncSqliteClient): Promise<Record<string, number>> {
  const entries: [string, number][] = [];
  for (const table of AUDITED_TABLES) entries.push([table, await countRows(client, table)]);
  return Object.fromEntries(entries);
}

test('a duplicate event replay is a no-op: no second event row and no second audit row', async () => {
  // Arrange
  const harness = await createHarness();
  const tasks = new TaskService({ client: harness.client, clock: harness.clock, ids: harness.ids });
  const task = await tasks.createTask(taskInput() as never);
  const envelope = {
    type: 'task.result' as const,
    idempotency_key: 'n8n:webhook:delivery-77',
    task_id: task.id,
    actor: 'n8n',
    payload: { ok: true },
    summary: 'result delivered by n8n',
  };

  // Act
  const first = await appendEvent(harness.client, envelope, harness.clock, harness.ids);
  const second = await appendEvent(harness.client, envelope, harness.clock, harness.ids);

  // Assert
  assert.equal(first.inserted, true);
  assert.equal(second.inserted, false);
  assert.equal(second.event.id, first.event.id, 'the replay must return the stored envelope');
  assert.equal(await countRows(harness.client, 'task_events'), 2, 'task.received plus one result event');
  assert.equal(await countRows(harness.client, 'audit_log'), 2);
  assert.deepEqual((await getEventByIdempotencyKey(harness.client, envelope.idempotency_key))?.payload, {
    ok: true,
  });
  await harness.dispose();
});

test('a throw inside a transaction leaves NO partial rows from that transaction', async () => {
  // Arrange
  const harness = await createHarness();
  const tasks = new TaskService({ client: harness.client, clock: harness.clock, ids: harness.ids });
  const task = await tasks.createTask(taskInput() as never);
  const before = await rowCounts(harness.client);

  // Act: a realistic composite unit of work that fails on its last step.
  await assert.rejects(
    harness.client.transaction(async () => {
        await tasks.transition(task.id, 'validated', { actor: 'validator' });
        await tasks.recordCost(task.id, {
          alias: 'mk-routine',
          real_model: 'routine-v3',
          provider: 'deepseek',
          tokens_in: 100,
          tokens_out: 50,
          usd: 0.004,
        });
        await appendEvent(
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
  assert.deepEqual(await rowCounts(harness.client), before);
  assert.equal((await tasks.getTask(task.id))?.state, 'received', 'the state change must be gone');
  assert.equal((await tasks.getTask(task.id))?.spent_usd, 0, 'the cost increment must be gone');
  assert.equal(await getEventByIdempotencyKey(harness.client, 'partial:1'), undefined);
  await harness.dispose();
});

test('an idempotency-key collision inside a transaction rolls the whole unit back', async () => {
  // Arrange
  const harness = await createHarness();
  const tasks = new TaskService({ client: harness.client, clock: harness.clock, ids: harness.ids });
  const task = await tasks.createTask(taskInput() as never);
  const before = await rowCounts(harness.client);

  // Act: reuse the createTask event key, which is UNIQUE.
  await assert.rejects(
    harness.client.transaction(async () => {
      await tasks.transition(task.id, 'validated', { actor: 'validator' });
      await harness.client.run(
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
  assert.deepEqual(await rowCounts(harness.client), before);
  assert.equal((await tasks.getTask(task.id))?.state, 'received');
  await harness.dispose();
});

test('restart recovery: an in-flight task is readable in its last persisted state after reopen', async () => {
  // Arrange
  const harness = await createFileHarness('restart');
  const file = harness.file as string;
  const tasks = new TaskService({ client: harness.client, clock: harness.clock, ids: harness.ids });
  const task = await tasks.createTask(taskInput({ idempotency_key: 'tg:update:restart' }) as never);
  await tasks.transition(task.id, 'validated', { actor: 'validator' });
  await tasks.transition(task.id, 'planned', { actor: 'planner' });
  await tasks.transition(task.id, 'queued', { actor: 'scheduler' });
  await tasks.transition(task.id, 'running', { actor: 'worker-a' });
  await tasks.recordCost(task.id, {
    alias: 'mk-research',
    real_model: 'research-v1',
    provider: 'dashscope',
    tokens_in: 5000,
    tokens_out: 800,
    usd: 0.031,
  });
  const expectedFingerprint = await databaseFingerprint(harness.client);
  const expectedCounts = await rowCounts(harness.client);

  // Act: simulate a hard process restart -- close the handle, reopen the same file.
  await harness.client.close();
  const reopened = new AsyncSqliteClient({ location: file });
  const recovered = await migrate(reopened, { dialect: 'sqlite' });
  const afterRestart = new TaskService({
    client: reopened,
    clock: fixedClock(TEST_EPOCH),
    ids: uuidSource,
  });
  const recoveredTask = await afterRestart.getTask(task.id);

  // Assert
  assert.equal(recovered.applied, false, 'migrate on a warm database must be a no-op');
  assert.equal(recoveredTask?.state, 'running', 'the in-flight state must have survived');
  assert.equal(recoveredTask?.iterations, 1);
  assert.ok(Math.abs((recoveredTask?.spent_usd ?? 0) - 0.031) < 1e-9);
  assert.equal((await listEventsForTask(reopened, task.id)).length, 6);
  assert.deepEqual(await rowCounts(reopened), expectedCounts);
  assert.equal(await databaseFingerprint(reopened), expectedFingerprint);

  // And the recovered task can still be advanced legally.
  const resumed = await afterRestart.transition(task.id, 'validating', { actor: 'worker-a' });
  assert.equal(resumed.task.state, 'validating');

  await reopened.close();
  await harness.dispose();
});

test('backup and restore round trip: the copy has identical row counts and checksum', async () => {
  // Arrange
  const harness = await createFileHarness('backup');
  const file = harness.file as string;
  const dir = harness.dir as string;
  const tasks = new TaskService({ client: harness.client, clock: harness.clock, ids: harness.ids });
  const integrations = new IntegrationService({ client: harness.client, clock: harness.clock });
  const dlq = new DeadLetterQueue({ client: harness.client, clock: harness.clock, ids: harness.ids });

  for (let i = 0; i < 5; i += 1) {
    const task = await tasks.createTask(taskInput({ idempotency_key: `tg:update:${i}` }) as never);
    await tasks.transition(task.id, 'validated', { actor: 'validator' });
    await tasks.recordCost(task.id, {
      alias: 'mk-fast',
      real_model: 'fast-v2',
      provider: 'minimax',
      tokens_in: 10 * i,
      tokens_out: 5 * i,
      usd: 0.001 * i,
    });
    if (i % 2 === 0) {
      await dlq.quarantine({
        event: { id: `evt-${i}`, type: 'task.result', task_id: task.id, payload: { i } },
        failureReason: 'downstream returned 503',
        attempts: 3,
      });
    }
  }
  await integrations.record('telegram-bot', {
    ui_status: 'present',
    backend_status: 'present',
    credential_status: 'present',
    verified_local: true,
    verified_staging: false,
    verified_production: false,
  });

  const originalCounts = await rowCounts(harness.client);
  const originalFingerprint = await databaseFingerprint(harness.client);

  // Act: a cold backup -- close, copy the single file, reopen the copy.
  await harness.client.close();
  const backupPath = path.join(dir, 'backup.sqlite');
  copyFileSync(file, backupPath);
  const restored = new AsyncSqliteClient({ location: backupPath });

  // Assert
  assert.ok(statSync(backupPath).size > 0, 'the backup file must not be empty');
  assert.deepEqual(await rowCounts(restored), originalCounts);
  assert.equal(await databaseFingerprint(restored), originalFingerprint);
  assert.equal(originalCounts.tasks, 5);
  assert.equal(originalCounts.dead_letters, 3);
  assert.equal((await migrate(restored, { dialect: 'sqlite' })).applied, false);

  // The restored database is writable and still enforces its constraints.
  const restoredTasks = new TaskService({
    client: restored,
    clock: fixedClock(TEST_EPOCH),
    ids: uuidSource,
  });
  const replay = await restoredTasks.createTask(taskInput({ idempotency_key: 'tg:update:0' }) as never);
  assert.equal((await rowCounts(restored)).tasks, 5, 'the restored database keeps its idempotency guarantee');
  assert.equal(replay.idempotency_key, 'tg:update:0');

  await restored.close();
  await harness.dispose();
});

test('a mutated backup produces a different fingerprint, proving the checksum is meaningful', async () => {
  // Arrange
  const harness = await createFileHarness('fingerprint');
  const tasks = new TaskService({ client: harness.client, clock: harness.clock, ids: harness.ids });
  await tasks.createTask(taskInput() as never);
  const before = await databaseFingerprint(harness.client);

  // Act
  await tasks.createTask(taskInput({ idempotency_key: 'tg:update:2' }) as never);
  const after = await databaseFingerprint(harness.client);

  // Assert
  assert.notEqual(before, after);
  await harness.dispose();
});

test('a failed event is quarantined with its payload, reason and attempt count', async () => {
  // Arrange
  const harness = await createHarness();
  const tasks = new TaskService({ client: harness.client, clock: harness.clock, ids: harness.ids });
  const task = await tasks.createTask(taskInput() as never);
  const dlq = new DeadLetterQueue({ client: harness.client, clock: harness.clock, ids: harness.ids });

  // Act
  const quarantined = await dlq.quarantine({
    event: { id: 'evt-1', type: 'model.call', task_id: task.id, payload: { alias: 'mk-code', attempt: 3 } },
    failureReason: 'provider timeout after 3 attempts',
    attempts: 3,
  });

  // Assert
  assert.equal(quarantined.failure_reason, 'provider timeout after 3 attempts');
  assert.equal(quarantined.attempts, 3);
  assert.deepEqual(quarantined.payload, { alias: 'mk-code', attempt: 3 });
  assert.equal((await dlq.listUnresolved()).length, 1);
  assert.equal((await dlq.resolve(quarantined.id))?.resolved_at !== null, true);
  assert.equal((await dlq.listUnresolved()).length, 0, 'a resolved letter leaves the queue');
  assert.equal(await countRows(harness.client, 'dead_letters'), 1, 'but the evidence row remains');
  await harness.dispose();
});

test('quarantining with fewer than one attempt is refused', async () => {
  // Arrange
  const harness = await createHarness();
  const dlq = new DeadLetterQueue({ client: harness.client, clock: harness.clock, ids: harness.ids });

  // Act / Assert
  await assert.rejects(
    dlq.quarantine({
        event: { id: 'e', type: 'model.call', task_id: null, payload: {} },
        failureReason: 'x',
        attempts: 0,
      }),
    RangeError,
  );
  await harness.dispose();
});

test('an audit row cannot be orphaned: deleting a referenced task is refused', async () => {
  // Arrange
  const harness = await createHarness();
  const tasks = new TaskService({ client: harness.client, clock: harness.clock, ids: harness.ids });
  const task = await tasks.createTask(taskInput() as never);

  // Act / Assert: audit_log uses ON DELETE RESTRICT, so audit history cannot be
  // destroyed by removing the task it describes.
  await assert.rejects(
    harness.client.run('DELETE FROM tasks WHERE id = ?', [task.id]),
    /FOREIGN KEY constraint failed/,
  );
  assert.equal(await countRows(harness.client, 'audit_log'), 1);
  await harness.dispose();
});

test('the integration matrix refuses to claim more than the evidence supports', async () => {
  // Arrange
  const harness = await createHarness();
  const integrations = new IntegrationService({ client: harness.client, clock: harness.clock });

  // Act
  const uiOnly = await integrations.record('gmail-panel', {
    ui_status: 'present',
    backend_status: 'absent',
    credential_status: 'absent',
    verified_local: false,
    verified_staging: false,
    verified_production: false,
  });
  const blocked = await integrations.record('whatsapp-send', {
    ui_status: 'present',
    backend_status: 'present',
    credential_status: 'absent',
    verified_local: false,
    verified_staging: false,
    verified_production: false,
  });
  const verified = await integrations.record('task-service', {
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
    (await integrations.listUnverified()).map((r) => r.component).sort(),
    ['gmail-panel', 'whatsapp-send'],
  );
  await harness.dispose();
});
