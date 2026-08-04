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

function setup(): { harness: Harness; service: TaskService } {
  const harness = createHarness();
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
function walk(service: TaskService, taskId: string, states: readonly TaskState[]): void {
  for (const state of states) {
    service.transition(taskId, state, { actor: 'reliability-worker' });
  }
}

test('createTask persists the task in state received with zero spend', () => {
  // Arrange
  const { harness, service } = setup();

  // Act
  const task = service.createTask(input());

  // Assert
  assert.equal(task.state, 'received');
  assert.equal(task.iterations, 0);
  assert.equal(task.spent_usd, 0);
  assert.equal(task.operator, 'operator-1');
  assert.equal(task.max_iterations, BUDGET.MAX_AGENT_ITERATIONS);
  assert.equal(service.getTask(task.id)?.goal, 'summarise the weekly reliability report');
  harness.dispose();
});

test('createTask is idempotent: the same idempotency key returns the same task and one row', () => {
  // Arrange
  const { harness, service } = setup();

  // Act
  const first = service.createTask(input({ idempotency_key: 'tg:update:4242' }));
  const second = service.createTask(input({ idempotency_key: 'tg:update:4242', goal: 'different goal text' }));

  // Assert
  assert.equal(second.id, first.id);
  assert.equal(countRows(harness.client, 'tasks'), 1);
  assert.equal(second.goal, first.goal, 'the replay must not overwrite the original goal');
  assert.equal(countRows(harness.client, 'task_events'), 1);
  harness.dispose();
});

test('createTask writes the task.received event and its audit row together', () => {
  // Arrange
  const { harness, service } = setup();

  // Act
  const task = service.createTask(input());
  const events = listEventsForTask(harness.client, task.id);
  const audit = listAuditForTask(harness.client, task.id);

  // Assert
  assert.equal(events.length, 1);
  assert.equal(events[0]?.type, 'task.received');
  assert.equal(audit.length, 1);
  assert.equal(audit[0]?.event_id, events[0]?.id);
  harness.dispose();
});

test('an illegal transition is rejected and names both states', () => {
  // Arrange
  const { harness, service } = setup();
  const task = service.createTask(input());

  // Act / Assert
  assert.throws(
    () => service.transition(task.id, 'running', { actor: 'planner' }),
    (error: unknown) => {
      assert.ok(error instanceof IllegalTransitionError);
      assert.equal(error.from, 'received');
      assert.equal(error.to, 'running');
      assert.match(error.message, /"received" -> "running"/);
      return true;
    },
  );
  assert.equal(service.getTask(task.id)?.state, 'received', 'state must not have moved');
  harness.dispose();
});

test('a legal transition updates state and appends event plus audit in one unit', () => {
  // Arrange
  const { harness, service } = setup();
  const task = service.createTask(input());

  // Act
  const outcome = service.transition(task.id, 'validated', {
    actor: 'validator',
    reason: 'schema check passed',
  });

  // Assert
  assert.equal(outcome.task.state, 'validated');
  assert.equal(outcome.from, 'received');
  assert.equal(outcome.quarantined, false);
  const events = listEventsForTask(harness.client, task.id);
  assert.equal(events.length, 2);
  assert.equal(events[1]?.type, 'task.state_changed');
  assert.deepEqual(events[1]?.payload, {
    from: 'received',
    to: 'validated',
    reason: 'schema check passed',
  });
  assert.equal(listAuditForTask(harness.client, task.id).length, 2);
  harness.dispose();
});

test('transition on an unknown task id throws TaskNotFoundError', () => {
  // Arrange
  const { harness, service } = setup();

  // Act / Assert
  assert.throws(
    () => service.transition('00000000-0000-4000-8000-000000000000', 'validated', { actor: 'x' }),
    TaskNotFoundError,
  );
  harness.dispose();
});

test('two concurrent transitions from the same observed state: exactly one succeeds', () => {
  // Arrange
  const { harness, service } = setup();
  const task = service.createTask(input());
  walk(service, task.id, ['validated', 'planned', 'queued']);
  const observed = service.getTask(task.id);
  assert.equal(observed?.state, 'queued');

  // Act: both writers acted on the same stale read of 'queued'.
  const winner = service.transition(task.id, 'running', {
    actor: 'worker-a',
    expectedFrom: 'queued',
  });

  // Assert
  assert.equal(winner.task.state, 'running');
  assert.throws(
    () => service.transition(task.id, 'running', { actor: 'worker-b', expectedFrom: 'queued' }),
    (error: unknown) => {
      assert.ok(error instanceof TransitionConflictError);
      assert.equal(error.expectedFrom, 'queued');
      assert.equal(error.actualState, 'running');
      return true;
    },
  );
  assert.equal(service.getTask(task.id)?.iterations, 1, 'the loser must not have consumed an iteration');
  harness.dispose();
});

test('the losing concurrent transition leaves no event or audit row behind', () => {
  // Arrange
  const { harness, service } = setup();
  const task = service.createTask(input());
  walk(service, task.id, ['validated', 'planned', 'queued']);
  service.transition(task.id, 'running', { actor: 'worker-a', expectedFrom: 'queued' });
  const eventsBefore = countRows(harness.client, 'task_events');
  const auditBefore = countRows(harness.client, 'audit_log');

  // Act
  assert.throws(
    () => service.transition(task.id, 'running', { actor: 'worker-b', expectedFrom: 'queued' }),
    TransitionConflictError,
  );

  // Assert
  assert.equal(countRows(harness.client, 'task_events'), eventsBefore);
  assert.equal(countRows(harness.client, 'audit_log'), auditBefore);
  harness.dispose();
});

test('entering running consumes exactly one iteration', () => {
  // Arrange
  const { harness, service } = setup();
  const task = service.createTask(input());

  // Act
  walk(service, task.id, ['validated', 'planned', 'queued', 'running']);

  // Assert
  assert.equal(service.getTask(task.id)?.iterations, 1);
  harness.dispose();
});

test('entering running past the iteration cap quarantines the task with an audit reason', () => {
  // Arrange
  const { harness, service } = setup();
  const task = service.createTask(input({ max_iterations: 2 }));
  walk(service, task.id, ['validated', 'planned', 'queued', 'running', 'failed', 'queued', 'running', 'failed', 'queued']);
  assert.equal(service.getTask(task.id)?.iterations, 2, 'the cap should now be exhausted');

  // Act
  const outcome = service.transition(task.id, 'running', { actor: 'worker-a' });

  // Assert
  assert.equal(outcome.quarantined, true);
  assert.equal(outcome.to, 'quarantined');
  assert.equal(outcome.requested, 'running');
  assert.equal(service.getTask(task.id)?.state, 'quarantined');
  assert.equal(service.getTask(task.id)?.iterations, 2, 'quarantining must not consume an iteration');
  const summaries = listAuditForTask(harness.client, task.id).map((row) => row.summary);
  assert.ok(
    summaries.some((s) => s.includes('iteration cap reached: 2/2')),
    `expected an audited cap reason, got: ${summaries.join(' | ')}`,
  );
  assert.ok(
    summaries.some((s) => s.includes('failed -> quarantined')),
    'the quarantine edge itself must be audited',
  );
  harness.dispose();
});

test('the iteration cap is the stricter of the task cap and BUDGET.MAX_AGENT_ITERATIONS', () => {
  // Act / Assert
  assert.equal(TaskService.iterationCap(3), 3);
  assert.equal(TaskService.iterationCap(999), BUDGET.MAX_AGENT_ITERATIONS);
  assert.equal(TaskService.iterationCap(BUDGET.MAX_AGENT_ITERATIONS), BUDGET.MAX_AGENT_ITERATIONS);
});

test('recordCost appends to the ledger and increments spent_usd atomically', () => {
  // Arrange
  const { harness, service } = setup();
  const task = service.createTask(input());

  // Act
  const first = service.recordCost(task.id, {
    alias: 'mk-routine',
    real_model: 'routine-v3',
    provider: 'deepseek',
    tokens_in: 1200,
    tokens_out: 340,
    usd: 0.0123,
  });
  const second = service.recordCost(task.id, {
    alias: 'mk-fast',
    real_model: 'fast-v2',
    provider: 'moonshot',
    tokens_in: 200,
    tokens_out: 90,
    usd: 0.02,
  });

  // Assert
  assert.notEqual(first.ledger_id, second.ledger_id);
  assert.equal(countRows(harness.client, 'cost_ledger'), 2);
  assert.ok(
    Math.abs(second.spent_usd - 0.0323) < 1e-9,
    `spent_usd should total 0.0323, got ${second.spent_usd}`,
  );
  const ledgerTotal = harness.client.get<{ total: number }>(
    'SELECT SUM(usd) AS total FROM cost_ledger WHERE task_id = ?',
    [task.id],
  );
  assert.ok(Math.abs(Number(ledgerTotal?.total) - second.spent_usd) < 1e-9, 'ledger and task total must agree');
  harness.dispose();
});

test('recordCost emits a cost.recorded event without leaking token counts as secrets', () => {
  // Arrange
  const { harness, service } = setup();
  const task = service.createTask(input());

  // Act
  service.recordCost(task.id, {
    alias: 'mk-code',
    real_model: 'code-v2',
    provider: 'zai',
    tokens_in: 10,
    tokens_out: 5,
    usd: 0.001,
  });
  const events = listEventsForTask(harness.client, task.id);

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
  harness.dispose();
});

test('recordCost against an unknown task throws and writes no ledger row', () => {
  // Arrange
  const { harness, service } = setup();

  // Act / Assert
  assert.throws(
    () =>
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
  assert.equal(countRows(harness.client, 'cost_ledger'), 0);
  harness.dispose();
});

test('a failure transition records the reason in tasks.failure', () => {
  // Arrange
  const { harness, service } = setup();
  const task = service.createTask(input());

  // Act
  const outcome = service.transition(task.id, 'failed', {
    actor: 'validator',
    reason: 'goal could not be parsed',
  });

  // Assert
  assert.equal(outcome.task.state, 'failed');
  assert.equal(outcome.task.failure, 'goal could not be parsed');
  harness.dispose();
});

test('terminal states accept no further transitions', () => {
  // Arrange
  const { harness, service } = setup();
  const task = service.createTask(input());
  service.transition(task.id, 'cancelled', { actor: 'operator-1', reason: 'operator changed mind' });

  // Act / Assert
  for (const target of ['queued', 'running', 'completed', 'validated'] as const) {
    assert.throws(
      () => service.transition(task.id, target, { actor: 'operator-1' }),
      IllegalTransitionError,
      `cancelled -> ${target} must be refused`,
    );
  }
  harness.dispose();
});
