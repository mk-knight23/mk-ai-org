/**
 * Append-only event log + audit trail.
 *
 * Two guarantees, both enforced by the database rather than by convention:
 *  1. Replaying the same `idempotency_key` is a no-op (UNIQUE + ON CONFLICT).
 *  2. An event and its audit row are written together or not at all -- callers
 *     wrap this in the SAME transaction as the state change it describes.
 */

import type { AsyncSqlClient } from '../contracts/sql.ts';
import type { AuditRecord, EventEnvelope, EventType } from '../contracts/events.ts';
import type { Clock, IdSource } from './clock.ts';

export interface AppendEventInput {
  readonly type: EventType;
  /** Stable key derived from the source event. Replay must be a no-op. */
  readonly idempotency_key: string;
  readonly task_id: string | null;
  readonly actor: string;
  readonly payload: unknown;
  /** One-line human-readable audit summary. Never contains secret values. */
  readonly summary: string;
  readonly occurred_at?: string;
}

export interface AppendEventResult {
  /** false when this idempotency_key had already been recorded. */
  readonly inserted: boolean;
  readonly event: EventEnvelope;
}

const INSERT_EVENT = `
  INSERT INTO task_events (id, type, idempotency_key, task_id, actor, occurred_at, payload)
  VALUES (?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT (idempotency_key) DO NOTHING
`;

const INSERT_AUDIT = `
  INSERT INTO audit_log (id, event_id, type, task_id, actor, summary, created_at)
  VALUES (?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT (event_id) DO NOTHING
`;

/**
 * Appends one event and its audit row. Returns `inserted: false` and the
 * previously stored envelope when the key has already been seen.
 */
export async function appendEvent(
  client: AsyncSqlClient,
  input: AppendEventInput,
  clock: Clock,
  ids: IdSource,
): Promise<AppendEventResult> {
  const occurredAt = input.occurred_at ?? clock.now();
  const eventId = ids.next();
  const payloadJson = JSON.stringify(input.payload ?? {});

  const result = await client.run(INSERT_EVENT, [
    eventId,
    input.type,
    input.idempotency_key,
    input.task_id,
    input.actor,
    occurredAt,
    payloadJson,
  ]);

  if (result.changes !== 1) {
    const existing = await getEventByIdempotencyKey(client, input.idempotency_key);
    if (existing === undefined) {
      // Insert reported no change yet no row exists: treat as a hard failure
      // rather than silently pretending the event was recorded.
      throw new Error(
        `event append for key "${input.idempotency_key}" changed no rows and no prior row exists`,
      );
    }
    return { inserted: false, event: existing };
  }

  await client.run(INSERT_AUDIT, [
    ids.next(),
    eventId,
    input.type,
    input.task_id,
    input.actor,
    input.summary,
    occurredAt,
  ]);

  return {
    inserted: true,
    event: {
      id: eventId,
      type: input.type,
      idempotency_key: input.idempotency_key,
      task_id: input.task_id,
      actor: input.actor,
      occurred_at: occurredAt,
      payload: input.payload,
    },
  };
}

interface EventRow {
  readonly id: string;
  readonly type: EventType;
  readonly idempotency_key: string;
  readonly task_id: string | null;
  readonly actor: string;
  readonly occurred_at: string;
  readonly payload: string;
}

function rowToEnvelope(row: EventRow): EventEnvelope {
  return {
    id: row.id,
    type: row.type,
    idempotency_key: row.idempotency_key,
    task_id: row.task_id,
    actor: row.actor,
    occurred_at: row.occurred_at,
    payload: JSON.parse(row.payload) as unknown,
  };
}

export async function getEventByIdempotencyKey(
  client: AsyncSqlClient,
  idempotencyKey: string,
): Promise<EventEnvelope | undefined> {
  const row = await client.get<EventRow>(
    'SELECT id, type, idempotency_key, task_id, actor, occurred_at, payload FROM task_events WHERE idempotency_key = ?',
    [idempotencyKey],
  );
  return row === undefined ? undefined : rowToEnvelope(row);
}

export async function listEventsForTask(
  client: AsyncSqlClient,
  taskId: string,
): Promise<EventEnvelope[]> {
  const rows = await client.all<EventRow>(
    'SELECT id, type, idempotency_key, task_id, actor, occurred_at, payload FROM task_events WHERE task_id = ? ORDER BY occurred_at, id',
    [taskId],
  );
  return rows.map(rowToEnvelope);
}

export async function listAuditForTask(
  client: AsyncSqlClient,
  taskId: string,
): Promise<AuditRecord[]> {
  return client.all<AuditRecord>(
    'SELECT id, event_id, type, task_id, actor, summary, created_at FROM audit_log WHERE task_id = ? ORDER BY created_at, id',
    [taskId],
  );
}

export async function countRows(client: AsyncSqlClient, table: string): Promise<number> {
  if (!/^[a-z_][a-z0-9_]*$/.test(table)) {
    throw new Error(`refusing to count rows for unsafe table name "${table}"`);
  }
  const row = await client.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`);
  return row === undefined ? 0 : Number(row.n);
}
