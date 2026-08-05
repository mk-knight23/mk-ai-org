/**
 * Dead letter queue.
 *
 * Nothing is ever silently dropped. When an event cannot be processed after its
 * retries, the full payload plus the failure reason and attempt count are
 * quarantined here so the reliability engineer can replay or discard deliberately.
 */

import type { AsyncSqlClient } from '../contracts/sql.ts';
import type { EventEnvelope } from '../contracts/events.ts';
import type { Clock, IdSource } from './clock.ts';
import { systemClock, uuidSource } from './clock.ts';

export interface DeadLetterRecord {
  readonly id: string;
  readonly event_id: string | null;
  readonly event_type: string;
  readonly task_id: string | null;
  readonly payload: unknown;
  readonly failure_reason: string;
  readonly attempts: number;
  readonly quarantined_at: string;
  readonly resolved_at: string | null;
}

const COLUMNS = `id, event_id, event_type, task_id, payload, failure_reason, attempts,
  quarantined_at, resolved_at`;

function rowToDeadLetter(row: Record<string, unknown>): DeadLetterRecord {
  return {
    id: String(row.id),
    event_id: row.event_id === null || row.event_id === undefined ? null : String(row.event_id),
    event_type: String(row.event_type),
    task_id: row.task_id === null || row.task_id === undefined ? null : String(row.task_id),
    payload: JSON.parse(String(row.payload)) as unknown,
    failure_reason: String(row.failure_reason),
    attempts: Number(row.attempts),
    quarantined_at: String(row.quarantined_at),
    resolved_at: row.resolved_at === null || row.resolved_at === undefined ? null : String(row.resolved_at),
  };
}

export interface QuarantineInput {
  readonly event: Pick<EventEnvelope, 'id' | 'type' | 'task_id' | 'payload'>;
  readonly failureReason: string;
  readonly attempts: number;
}

export class DeadLetterQueue {
  #client: AsyncSqlClient;
  #clock: Clock;
  #ids: IdSource;

  constructor(deps: { client: AsyncSqlClient; clock?: Clock; ids?: IdSource }) {
    this.#client = deps.client;
    this.#clock = deps.clock ?? systemClock;
    this.#ids = deps.ids ?? uuidSource;
  }

  async quarantine(input: QuarantineInput): Promise<DeadLetterRecord> {
    if (input.attempts < 1) {
      throw new RangeError(`attempts must be at least 1, received ${String(input.attempts)}`);
    }
    const id = this.#ids.next();
    await this.#client.run(
      `INSERT INTO dead_letters (id, event_id, event_type, task_id, payload, failure_reason,
         attempts, quarantined_at, resolved_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
      [
        id,
        input.event.id,
        input.event.type,
        input.event.task_id,
        JSON.stringify(input.event.payload ?? {}),
        input.failureReason,
        input.attempts,
        this.#clock.now(),
      ],
    );
    const stored = await this.get(id);
    if (stored === undefined) throw new Error(`dead letter ${id} vanished after insert`);
    return stored;
  }

  async get(id: string): Promise<DeadLetterRecord | undefined> {
    const row = await this.#client.get<Record<string, unknown>>(
      `SELECT ${COLUMNS} FROM dead_letters WHERE id = ?`,
      [id],
    );
    return row === undefined ? undefined : rowToDeadLetter(row);
  }

  async listUnresolved(): Promise<DeadLetterRecord[]> {
    const rows = await this.#client.all<Record<string, unknown>>(
      `SELECT ${COLUMNS} FROM dead_letters WHERE resolved_at IS NULL ORDER BY quarantined_at, id`,
    );
    return rows.map(rowToDeadLetter);
  }

  /** Marks a quarantined event as deliberately handled. The evidence row remains. */
  async resolve(id: string): Promise<DeadLetterRecord | undefined> {
    await this.#client.run(
      'UPDATE dead_letters SET resolved_at = ? WHERE id = ? AND resolved_at IS NULL',
      [this.#clock.now(), id],
    );
    return this.get(id);
  }
}
