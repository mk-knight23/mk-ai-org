/**
 * The authoritative owner of task state.
 *
 * Non-negotiables encoded here:
 *  - LEGAL_TRANSITIONS (frozen contract) is the only transition table. A model may
 *    propose a transition; this service decides. Nothing else writes tasks.state.
 *  - Every state change writes a task.state_changed event AND an audit_log row in
 *    the same transaction as the UPDATE. There is no window where state moved but
 *    the audit trail did not.
 *  - The UPDATE is conditional on the expected `from` state and asserts
 *    changes === 1, so two concurrent writers cannot both win.
 *  - Entering `running` beyond the iteration cap quarantines the task instead.
 *
 * Persistence lives in task-repository.ts; this file is policy only.
 */

import type { AsyncSqlClient } from '../contracts/sql.ts';
import type { Intent, RiskLevel, TaskRecord, TaskState, Worker } from '../contracts/task.ts';
import { isLegalTransition } from '../contracts/task.ts';
import { BUDGET } from '../contracts/budget.ts';
import type { Clock, IdSource } from './clock.ts';
import { systemClock, uuidSource } from './clock.ts';
import { appendEvent } from './event-store.ts';
import { IllegalTransitionError, TaskNotFoundError, TransitionConflictError } from './errors.ts';
import {
  countTaskEvents,
  incrementSpend,
  insertCostRow,
  insertTask,
  selectState,
  selectTask,
  selectTaskByIdempotencyKey,
  selectTasksByState,
  updateStateConditional,
} from './task-repository.ts';
import type { TaskSource } from './task-repository.ts';

export type { TaskSource } from './task-repository.ts';
export { rowToTask } from './task-repository.ts';

export interface CreateTaskInput {
  readonly operator: string;
  readonly source: TaskSource;
  readonly intent: Intent;
  readonly risk: RiskLevel;
  readonly goal: string;
  /** Stable key from the source system. Creating twice with the same key is a no-op. */
  readonly idempotency_key: string;
  readonly project?: string | null;
  readonly worker?: Worker;
  readonly model_alias?: string | null;
  readonly real_model?: string | null;
  readonly budget_usd?: number;
  readonly max_iterations?: number;
}

export interface TransitionOptions {
  readonly actor: string;
  readonly reason?: string;
  /**
   * The state the caller believes the task is in. Supply it whenever the read and
   * the write are separated in time: the conditional UPDATE then makes the loser
   * of a race fail with TransitionConflictError instead of overwriting.
   */
  readonly expectedFrom?: TaskState;
  readonly result?: string | null;
  readonly failure?: string | null;
  /** Override the derived event idempotency key with an upstream one. */
  readonly eventKey?: string;
}

export interface TransitionOutcome {
  readonly task: TaskRecord;
  readonly from: TaskState;
  /** The state actually reached. Differs from `requested` when the cap intervened. */
  readonly to: TaskState;
  readonly requested: TaskState;
  readonly quarantined: boolean;
  readonly reason: string | null;
}

export interface CostEntry {
  readonly alias: string;
  readonly real_model: string;
  readonly provider: string;
  readonly tokens_in: number;
  readonly tokens_out: number;
  readonly usd: number;
  readonly occurred_at?: string;
}

export interface CostOutcome {
  readonly ledger_id: string;
  readonly task: TaskRecord;
  readonly spent_usd: number;
}

export interface TaskServiceDeps {
  readonly client: AsyncSqlClient;
  readonly clock?: Clock;
  readonly ids?: IdSource;
}

interface StateChange {
  readonly actor: string;
  readonly reason: string | null;
  readonly result: string | null;
  readonly failure: string | null;
  readonly incrementIteration: boolean;
  readonly eventKey: string | null;
}

export class TaskService {
  #client: AsyncSqlClient;
  #clock: Clock;
  #ids: IdSource;

  constructor(deps: TaskServiceDeps) {
    this.#client = deps.client;
    this.#clock = deps.clock ?? systemClock;
    this.#ids = deps.ids ?? uuidSource;
  }

  /** Effective iteration cap: the stricter of the task's own cap and global policy. */
  static iterationCap(maxIterations: number): number {
    return Math.min(maxIterations, BUDGET.MAX_AGENT_ITERATIONS);
  }

  getTask(taskId: string): Promise<TaskRecord | undefined> {
    return selectTask(this.#client, taskId);
  }

  findByIdempotencyKey(key: string): Promise<TaskRecord | undefined> {
    return selectTaskByIdempotencyKey(this.#client, key);
  }

  listByState(state: TaskState): Promise<TaskRecord[]> {
    return selectTasksByState(this.#client, state);
  }

  /**
   * Idempotent on `idempotency_key`. Calling twice with the same key returns the
   * SAME task and inserts no second row and no second event.
   */
  createTask(input: CreateTaskInput): Promise<TaskRecord> {
    return this.#client.transaction(async () => {
      const existing = await this.findByIdempotencyKey(input.idempotency_key);
      if (existing !== undefined) return existing;

      const now = this.#clock.now();
      const id = this.#ids.next();

      const changes = await insertTask(this.#client, {
        id,
        operator: input.operator,
        source: input.source,
        project: input.project ?? null,
        intent: input.intent,
        risk: input.risk,
        worker: input.worker ?? 'none',
        model_alias: input.model_alias ?? null,
        real_model: input.real_model ?? null,
        budget_usd: input.budget_usd ?? 0,
        goal: input.goal,
        max_iterations: input.max_iterations ?? BUDGET.MAX_AGENT_ITERATIONS,
        created_at: now,
        idempotency_key: input.idempotency_key,
      });

      if (changes !== 1) {
        // Another writer won the unique index between our SELECT and INSERT.
        const raced = await this.findByIdempotencyKey(input.idempotency_key);
        if (raced === undefined) {
          throw new Error(`task insert for key "${input.idempotency_key}" changed no rows`);
        }
        return raced;
      }

      await appendEvent(
        this.#client,
        {
          type: 'task.received',
          idempotency_key: `task.received:${input.idempotency_key}`,
          task_id: id,
          actor: input.operator,
          summary: `task received from ${input.source} with intent ${input.intent} (risk ${input.risk})`,
          payload: {
            intent: input.intent,
            risk: input.risk,
            source: input.source,
            project: input.project ?? null,
          },
          occurred_at: now,
        },
        this.#clock,
        this.#ids,
      );

      return await this.#require(id);
    });
  }

  /**
   * Moves a task to `to`, or refuses. State change + event + audit row are one
   * atomic unit. Returns the reached state, which is `quarantined` when the
   * iteration cap intervened.
   */
  transition(
    taskId: string,
    to: TaskState,
    options: TransitionOptions,
  ): Promise<TransitionOutcome> {
    return this.#client.transaction(async () => {
      const current = await this.#require(taskId);
      const from = options.expectedFrom ?? current.state;
      if (!isLegalTransition(from, to)) throw new IllegalTransitionError(from, to);

      if (to === 'running' && current.iterations >= TaskService.iterationCap(current.max_iterations)) {
        return await this.#quarantineForCap(current, from, options);
      }

      const task = await this.#apply(taskId, from, to, {
        actor: options.actor,
        reason: options.reason ?? null,
        result: options.result ?? null,
        failure: options.failure ?? (to === 'failed' ? options.reason ?? null : null),
        incrementIteration: to === 'running',
        eventKey: options.eventKey ?? null,
      });

      return { task, from, to, requested: to, quarantined: false, reason: options.reason ?? null };
    });
  }

  /**
   * Appends a cost row and increments tasks.spent_usd in one transaction, so the
   * materialised total can never disagree with the ledger.
   */
  recordCost(taskId: string, entry: CostEntry): Promise<CostOutcome> {
    return this.#client.transaction(async () => {
      await this.#require(taskId);
      const ledgerId = this.#ids.next();
      const occurredAt = entry.occurred_at ?? this.#clock.now();

      await insertCostRow(this.#client, {
        id: ledgerId,
        task_id: taskId,
        alias: entry.alias,
        real_model: entry.real_model,
        provider: entry.provider,
        tokens_in: entry.tokens_in,
        tokens_out: entry.tokens_out,
        usd: entry.usd,
        occurred_at: occurredAt,
      });

      if ((await incrementSpend(this.#client, taskId, entry.usd, occurredAt)) !== 1) {
        throw new TaskNotFoundError(taskId);
      }

      await appendEvent(
        this.#client,
        {
          type: 'cost.recorded',
          idempotency_key: `cost.recorded:${ledgerId}`,
          task_id: taskId,
          actor: entry.alias,
          summary: `cost ${entry.usd.toFixed(6)} USD via ${entry.provider} (${entry.tokens_in} in / ${entry.tokens_out} out)`,
          payload: {
            alias: entry.alias,
            provider: entry.provider,
            tokens_in: entry.tokens_in,
            tokens_out: entry.tokens_out,
            usd: entry.usd,
          },
          occurred_at: occurredAt,
        },
        this.#clock,
        this.#ids,
      );

      const after = await this.#require(taskId);
      return { ledger_id: ledgerId, task: after, spent_usd: after.spent_usd };
    });
  }

  /**
   * The cap is exhausted. LEGAL_TRANSITIONS has no queued -> quarantined edge, so
   * we walk the two legal edges queued -> failed -> quarantined. Both are audited.
   */
  async #quarantineForCap(
    current: TaskRecord,
    from: TaskState,
    options: TransitionOptions,
  ): Promise<TransitionOutcome> {
    const cap = TaskService.iterationCap(current.max_iterations);
    const reason = `iteration cap reached: ${current.iterations}/${cap} (BUDGET.MAX_AGENT_ITERATIONS=${BUDGET.MAX_AGENT_ITERATIONS}); refusing to enter running`;
    const suffixed = (suffix: string): string | null =>
      options.eventKey === undefined ? null : `${options.eventKey}:${suffix}`;

    const base = {
      actor: options.actor,
      reason,
      result: null,
      failure: reason,
      incrementIteration: false,
    };

    await this.#apply(current.id, from, 'failed', { ...base, eventKey: suffixed('cap-failed') });
    const task = await this.#apply(current.id, 'failed', 'quarantined', {
      ...base,
      eventKey: suffixed('cap-quarantined'),
    });

    return { task, from, to: 'quarantined', requested: 'running', quarantined: true, reason };
  }

  async #apply(
    taskId: string,
    from: TaskState,
    to: TaskState,
    change: StateChange,
  ): Promise<TaskRecord> {
    const now = this.#clock.now();
    const changes = await updateStateConditional(this.#client, {
      taskId,
      from,
      to,
      updatedAt: now,
      iterationDelta: change.incrementIteration ? 1 : 0,
      result: change.result,
      failure: change.failure,
    });

    if (changes !== 1) {
      throw new TransitionConflictError(taskId, from, await selectState(this.#client, taskId));
    }

    const ordinal = await countTaskEvents(this.#client, taskId);
    await appendEvent(
      this.#client,
      {
        type: 'task.state_changed',
        idempotency_key:
          change.eventKey ?? `task.state_changed:${taskId}:${ordinal}:${from}->${to}`,
        task_id: taskId,
        actor: change.actor,
        summary: `state ${from} -> ${to}${change.reason === null ? '' : `: ${change.reason}`}`,
        payload: { from, to, reason: change.reason },
        occurred_at: now,
      },
      this.#clock,
      this.#ids,
    );

    return this.#require(taskId);
  }

  async #require(taskId: string): Promise<TaskRecord> {
    const task = await selectTask(this.#client, taskId);
    if (task === undefined) throw new TaskNotFoundError(taskId);
    return task;
  }
}
