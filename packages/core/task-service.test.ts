import test from 'node:test';
import assert from 'node:assert/strict';
import { BUDGET } from '../contracts/budget.ts';
import type { TaskState } from '../contracts/task.ts';
import { IllegalTransitionError, TaskNotFoundError, TransitionConflictError } from './errors.ts';
import { countRows, listAuditForTask, listEventsForTask } from './event-store.ts';
import { TaskService } from './task-service.ts';
import type { CreateTaskInput } from './task-service.ts';
import { createHarness, taskInput } from './test-support.ts';
import type { Harness } from './test-support.ts';

async function setup(): Promise<{ harness: Harness; service: TaskService }> {
  const harness = await createHarness();
  const service = new TaskService({
    client: harness.client,
    clock: harness.clock,
    ids: harness.ids,
  });
  return { harness, service };
}

function input(overrides: Record<string, unknown> = {}): CreateTaskInput {
  return taskInput(overrides) as unknown as CreateTaskInput;
}

/** Walks a task through a chain of legal states. */
async function walk(
  service: TaskService,
  taskId: string,
  states: readonly TaskState[],
): Promise<void> {
  for (const state of states) {
    await service.transition(taskId, state, { actor: 'reliability-worker' });
  }
}

test('createTask persists the task in state received with zero spend', async () => {
  // Arrange
  const { harness, service } = await setup();

  // Act
  const task = await service.createTask(input());

  // Assert
  assert.equal(task.state, 'received');
  assert.equal(task.iterations, 0);
  assert.equal(task.spent_usd, 0);
  assert.equal(task.operator, 'operator-1');
  assert.equal(task.max_iterations, BUDGET.MAX_AGENT_ITERATIONS);
  assert.equal((await service.getTask(task.id))?.goal, 'summarise the weekly reliability report');
  await harness.dispose();
});

test('createTask is idempotent: the same idempotency key returns the same task and one row', async () => {
  // Arrange
  const { harness, service } = await setup();

  // Act
  const first = await service.createTask(input({ idempotency_key: 'tg:update:4242' }));
  const second = await service.createTask(input({ idempotency_key: 'tg:update:4242', goal: 'different goal text' }));

  // Assert
  assert.equal(second.id, first.id);
  assert.equal(await countRows(harness.client, 'tasks'), 1);
  assert.equal(second.goal, first.goal, 'the replay must not overwrite the original goal');
  assert.equal(await countRows(harness.client, 'task_events'), 1);
  await harness.dispose();
});

test('createTask writes the task.received event and its audit row together', async () => {
  // Arrange
  const { harness, service } = await setup();

  // Act
  const task = await service.createTask(input());
  const events = await listEventsForTask(harness.client, task.id);
  const audit = await listAuditForTask(harness.client, task.id);

  // Assert
  assert.equal(events.length, 1);
  assert.equal(events[0]?.type, 'task.received');
  assert.equal(audit.length, 1);
  assert.equal(audit[0]?.event_id, events[0]?.id);
  await harness.dispose();
});

test('an illegal transition is rejected and names both states', async () => {
  // Arrange
  const { harness, service } = await setup();
  const task = await service.createTask(input());

  // Act / Assert
  await assert.rejects(
    service.transition(task.id, 'running', { actor: 'planner' }),
    (error: unknown) => {
      assert.ok(error instanceof IllegalTransitionError);
      assert.equal(error.from, 'received');
      assert.equal(error.to, 'running');
      assert.match(error.message, /"received" -> "running"/);
      return true;
    },
  );
  assert.equal((await service.getTask(task.id))?.state, 'received', 'state must not have moved');
  await harness.dispose();
});

test('a legal transition updates state and appends event plus audit in one unit', async () => {
  // Arrange
  const { harness, service } = await setup();
  const task = await service.createTask(input());

  // Act
  const outcome = await service.transition(task.id, 'validated', {
    actor: 'validator',
    reason: 'schema check passed',
  });

  // Assert
  assert.equal(outcome.task.state, 'validated');
  assert.equal(outcome.from, 'received');
  assert.equal(outcome.quarantined, false);
  const events = await listEventsForTask(harness.client, task.id);
  assert.equal(events.length, 2);
  assert.equal(events[1]?.type, 'task.state_changed');
  assert.deepEqual(events[1]?.payload, {
    from: 'received',
    to: 'validated',
    reason: 'schema check passed',
  });
  assert.equal((await listAuditForTask(harness.client, task.id)).length, 2);
  await harness.dispose();
});

test('transition on an unknown task id throws TaskNotFoundError', async () => {
  // Arrange
  const { harness, service } = await setup();

  // Act / Assert
  await assert.rejects(
    service.transition('00000000-0000-4000-8000-000000000000', 'validated', { actor: 'x' }),
    TaskNotFoundError,
  );
  await harness.dispose();
});

test('two concurrent transitions from the same observed state: exactly one succeeds', async () => {
  // Arrange
  const { harness, service } = await setup();
  const task = await service.createTask(input());
  await walk(service, task.id, ['validated', 'planned', 'queued']);
  const observed = await service.getTask(task.id);
  assert.equal(observed?.state, 'queued');

  // Act: both writers acted on the same stale read of 'queued'.
  const winner = await service.transition(task.id, 'running', {
    actor: 'worker-a',
    expectedFrom: 'queued',
  });

  // Assert
  assert.equal(winner.task.state, 'running');
  await assert.rejects(
    service.transition(task.id, 'running', { actor: 'worker-b', expectedFrom: 'queued' }),
    (error: unknown) => {
      assert.ok(error instanceof TransitionConflictError);
      assert.equal(error.expectedFrom, 'queued');
      assert.equal(error.actualState, 'running');
      return true;
    },
  );
  assert.equal((await service.getTask(task.id))?.iterations, 1, 'the loser must not have consumed an iteration');
  await harness.dispose();
});

test('the losing concurrent transition leaves no event or audit row behind', async () => {
  // Arrange
  const { harness, service } = await setup();
  const task = await service.createTask(input());
  await walk(service, task.id, ['validated', 'planned', 'queued']);
  await service.transition(task.id, 'running', { actor: 'worker-a', expectedFrom: 'queued' });
  const eventsBefore = await countRows(harness.client, 'task_events');
  const auditBefore = await countRows(harness.client, 'audit_log');

  // Act
  await assert.rejects(
    service.transition(task.id, 'running', { actor: 'worker-b', expectedFrom: 'queued' }),
    TransitionConflictError,
  );

  // Assert
  assert.equal(await countRows(harness.client, 'task_events'), eventsBefore);
  assert.equal(await countRows(harness.client, 'audit_log'), auditBefore);
  await harness.dispose();
});

test('entering running consumes exactly one iteration', async () => {
  // Arrange
  const { harness, service } = await setup();
  const task = await service.createTask(input());

  // Act
  await walk(service, task.id, ['validated', 'planned', 'queued', 'running']);

  // Assert
  assert.equal((await service.getTask(task.id))?.iterations, 1);
  await harness.dispose();
});

test('entering running past the iteration cap quarantines the task with an audit reason', async () => {
  // Arrange
  const { harness, service } = await setup();
  const task = await service.createTask(input({ max_iterations: 2 }));
  await walk(service, task.id, ['validated', 'planned', 'queued', 'running', 'failed', 'queued', 'running', 'failed', 'queued']);
  assert.equal((await service.getTask(task.id))?.iterations, 2, 'the cap should now be exhausted');

  // Act
  const outcome = await service.transition(task.id, 'running', { actor: 'worker-a' });

  // Assert
  assert.equal(outcome.quarantined, true);
  assert.equal(outcome.to, 'quarantined');
  assert.equal(outcome.requested, 'running');
  assert.equal((await service.getTask(task.id))?.state, 'quarantined');
  assert.equal((await service.getTask(task.id))?.iterations, 2, 'quarantining must not consume an iteration');
  const summaries = (await listAuditForTask(harness.client, task.id)).map((row) => row.summary);
  assert.ok(
    summaries.some((s) => s.includes('iteration cap reached: 2/2')),
    `expected an audited cap reason, got: ${summaries.join(' | ')}`,
  );
  assert.ok(
    summaries.some((s) => s.includes('failed -> quarantined')),
    'the quarantine edge itself must be audited',
  );
  await harness.dispose();
});

test('the iteration cap is the stricter of the task cap and BUDGET.MAX_AGENT_ITERATIONS', async () => {
  // Act / Assert
  assert.equal(TaskService.iterationCap(3), 3);
  assert.equal(TaskService.iterationCap(999), BUDGET.MAX_AGENT_ITERATIONS);
  assert.equal(TaskService.iterationCap(BUDGET.MAX_AGENT_ITERATIONS), BUDGET.MAX_AGENT_ITERATIONS);
});

test('recordCost appends to the ledger and increments spent_usd atomically', async () => {
  // Arrange
  const { harness, service } = await setup();
  const task = await service.createTask(input());

  // Act
  const first = await service.recordCost(task.id, {
    alias: 'mk-routine',
    real_model: 'routine-v3',
    provider: 'deepseek',
    tokens_in: 1200,
    tokens_out: 340,
    usd: 0.0123,
  });
  const second = await service.recordCost(task.id, {
    alias: 'mk-fast',
    real_model: 'fast-v2',
    provider: 'moonshot',
    tokens_in: 200,
    tokens_out: 90,
    usd: 0.02,
  });

  // Assert
  assert.notEqual(first.ledger_id, second.ledger_id);
  assert.equal(await countRows(harness.client, 'cost_ledger'), 2);
  assert.ok(
    Math.abs(second.spent_usd - 0.0323) < 1e-9,
    `spent_usd should total 0.0323, got ${second.spent_usd}`,
  );
  const ledgerTotal = await harness.client.get<{ total: number }>(
    'SELECT SUM(usd) AS total FROM cost_ledger WHERE task_id = ?',
    [task.id],
  );
  assert.ok(Math.abs(Number(ledgerTotal?.total) - second.spent_usd) < 1e-9, 'ledger and task total must agree');
  await harness.dispose();
});

test('recordCost emits a cost.recorded event without leaking token counts as secrets', async () => {
  // Arrange
  const { harness, service } = await setup();
  const task = await service.createTask(input());

  // Act
  await service.recordCost(task.id, {
    alias: 'mk-code',
    real_model: 'code-v2',
    provider: 'zai',
    tokens_in: 10,
    tokens_out: 5,
    usd: 0.001,
  });
  const events = await listEventsForTask(harness.client, task.id);

  // Assert
  const cost = events.find((event) => event.type === 'cost.recorded');
  assert.notEqual(cost, undefined);
  assert.deepEqual(cost?.payload, {
    alias: 'mk-code',
    provider: 'zai',
    tokens_in: 10,
    tokens_out: 5,
    usd: 0.001,
  });
  await harness.dispose();
});

test('recordCost against an unknown task throws and writes no ledger row', async () => {
  // Arrange
  const { harness, service } = await setup();

  // Act / Assert
  await assert.rejects(
    service.recordCost('00000000-0000-4000-8000-000000000000', {
        alias: 'mk-fast',
        real_model: 'fast-v2',
        provider: 'deepseek',
        tokens_in: 1,
        tokens_out: 1,
        usd: 0.5,
      }),
    TaskNotFoundError,
  );
  assert.equal(await countRows(harness.client, 'cost_ledger'), 0);
  await harness.dispose();
});

test('a failure transition records the reason in tasks.failure', async () => {
  // Arrange
  const { harness, service } = await setup();
  const task = await service.createTask(input());

  // Act
  const outcome = await service.transition(task.id, 'failed', {
    actor: 'validator',
    reason: 'goal could not be parsed',
  });

  // Assert
  assert.equal(outcome.task.state, 'failed');
  assert.equal(outcome.task.failure, 'goal could not be parsed');
  await harness.dispose();
});

test('terminal states accept no further transitions', async () => {
  // Arrange
  const { harness, service } = await setup();
  const task = await service.createTask(input());
  await service.transition(task.id, 'cancelled', { actor: 'operator-1', reason: 'operator changed mind' });

  // Act / Assert
  for (const target of ['queued', 'running', 'completed', 'validated'] as const) {
    await assert.rejects(
    service.transition(task.id, target, { actor: 'operator-1' }),
      IllegalTransitionError,
      `cancelled -> ${target} must be refused`,
    );
  }
  await harness.dispose();
});
