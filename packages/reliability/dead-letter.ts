/**
 * Dead-letter queue over the frozen AsyncSqlClient contract. Owner: Team I (I2).
 *
 * Idempotency is keyed on EventEnvelope.idempotency_key. A replayed failure of the
 * same source event updates the existing row's attempt count instead of creating a
 * second dead letter, so an at-least-once delivery bus cannot inflate the queue.
 */

import type { EventEnvelope } from '../contracts/events.ts';
import type { AsyncSqlClient } from '../contracts/sql.ts';
import type { Clock } from './timing.ts';

export const DEAD_LETTER_STATUSES = ['dead', 'requeued', 'quarantined'] as const;
export type DeadLetterStatus = (typeof DEAD_LETTER_STATUSES)[number];

/** Requeues allowed before the letter is force-quarantined for operator review. */
export const MAX_REQUEUE_ATTEMPTS = 2;

export interface DeadLetterRow {
  readonly id: string;
  readonly idempotency_key: string;
  readonly event_id: string;
  readonly event_type: string;
  readonly task_id: string | null;
  readonly actor: string;
  readonly payload_json: string;
  readonly attempts: number;
  readonly reason: string;
  readonly status: DeadLetterStatus;
  readonly requeue_count: number;
  readonly first_seen_at: string;
  readonly updated_at: string;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS dead_letters (
  id              TEXT PRIMARY KEY,
  idempotency_key TEXT NOT NULL UNIQUE,
  event_id        TEXT NOT NULL,
  event_type      TEXT NOT NULL,
  task_id         TEXT,
  actor           TEXT NOT NULL,
  payload_json    TEXT NOT NULL,
  attempts        INTEGER NOT NULL,
  reason          TEXT NOT NULL,
  status          TEXT NOT NULL,
  requeue_count   INTEGER NOT NULL DEFAULT 0,
  first_seen_at   TEXT NOT NULL,
  updated_at      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS dead_letters_status_idx ON dead_letters (status, updated_at);
`;

export async function initDeadLetterStore(sql: AsyncSqlClient): Promise<void> {
  await sql.exec(SCHEMA);
}

export interface EnqueueInput {
  readonly event: EventEnvelope<unknown>;
  readonly attempts: number;
  readonly reason: string;
}

export interface EnqueueResult {
  readonly created: boolean;
  readonly row: DeadLetterRow;
  readonly reason: string;
}

export interface DeadLetterDeps {
  readonly clock: Clock;
  readonly newId?: () => string;
}

function nowIso(deps: DeadLetterDeps): string {
  return new Date(deps.clock()).toISOString();
}

async function findByKey(sql: AsyncSqlClient, key: string): Promise<DeadLetterRow | undefined> {
  return await sql.get<DeadLetterRow>('SELECT * FROM dead_letters WHERE idempotency_key = ?', [key]);
}

export async function getDeadLetter(sql: AsyncSqlClient, id: string): Promise<DeadLetterRow | undefined> {
  return await sql.get<DeadLetterRow>('SELECT * FROM dead_letters WHERE id = ?', [id]);
}

export async function findDeadLetterByKey(sql: AsyncSqlClient, key: string): Promise<DeadLetterRow | undefined> {
  return await findByKey(sql, key);
}

/**
 * Records a final failure. Idempotent on `event.idempotency_key`:
 * the second call for the same key returns created=false and keeps one row.
 */
export async function enqueueDeadLetter(
  sql: AsyncSqlClient,
  input: EnqueueInput,
  deps: DeadLetterDeps,
): Promise<EnqueueResult> {
  const newId = deps.newId ?? (() => `dl-${input.event.idempotency_key}`);
  const ts = nowIso(deps);

  return await sql.transaction(async () => {
    const existing = await findByKey(sql, input.event.idempotency_key);
    if (existing !== undefined) {
      // Keep the highest attempt count seen; never duplicate the letter.
      const attempts = Math.max(existing.attempts, input.attempts);
      await sql.run('UPDATE dead_letters SET attempts = ?, updated_at = ? WHERE id = ?', [
        attempts,
        ts,
        existing.id,
      ]);
      const row = await getDeadLetter(sql, existing.id) as DeadLetterRow;
      return {
        created: false,
        row,
        reason: `duplicate replay of idempotency_key "${input.event.idempotency_key}"; existing dead letter ${existing.id} left in place`,
      };
    }

    const id = newId();
    await sql.run(
      `INSERT INTO dead_letters
       (id, idempotency_key, event_id, event_type, task_id, actor, payload_json,
        attempts, reason, status, requeue_count, first_seen_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [
        id,
        input.event.idempotency_key,
        input.event.id,
        input.event.type,
        input.event.task_id,
        input.event.actor,
        JSON.stringify(input.event.payload ?? null),
        input.attempts,
        input.reason,
        'dead',
        0,
        ts,
        ts,
      ],
    );
    const row = await getDeadLetter(sql, id) as DeadLetterRow;
    return { created: true, row, reason: `dead letter ${id} created` };
  });
}

export interface ListOptions {
  readonly status?: DeadLetterStatus;
  readonly limit?: number;
}

export async function listDeadLetters(sql: AsyncSqlClient, opts: ListOptions = {}): Promise<DeadLetterRow[]> {
  const limit = opts.limit ?? 50;
  if (opts.status !== undefined) {
    return await sql.all<DeadLetterRow>(
      'SELECT * FROM dead_letters WHERE status = ? ORDER BY first_seen_at ASC, id ASC LIMIT ?',
      [opts.status, limit],
    );
  }
  return await sql.all<DeadLetterRow>(
    'SELECT * FROM dead_letters ORDER BY first_seen_at ASC, id ASC LIMIT ?',
    [limit],
  );
}

export async function countByStatus(sql: AsyncSqlClient): Promise<Readonly<Record<string, number>>> {
  const rows = await sql.all<{ status: string; n: number }>(
    'SELECT status, COUNT(*) AS n FROM dead_letters GROUP BY status',
  );
  const out: Record<string, number> = {};
  for (const r of rows) out[r.status] = Number(r.n);
  return Object.freeze(out);
}

export interface RequeueResult {
  readonly requeued: boolean;
  readonly row: DeadLetterRow | undefined;
  /** The event payload to republish, decoded. Null when the requeue was refused. */
  readonly replay: { readonly type: string; readonly payload: unknown } | null;
  readonly reason: string;
}

/**
 * Requeues a dead letter for another run. Once MAX_REQUEUE_ATTEMPTS is reached the
 * letter is quarantined instead — an endlessly requeued letter is a loop, not a fix.
 */
export async function requeueDeadLetter(
  sql: AsyncSqlClient,
  id: string,
  deps: DeadLetterDeps,
): Promise<RequeueResult> {
  const ts = nowIso(deps);
  return await sql.transaction(async () => {
    const row = await getDeadLetter(sql, id);
    if (row === undefined) {
      return { requeued: false, row: undefined, replay: null, reason: `dead letter ${id} not found` };
    }
    if (row.status === 'quarantined') {
      return {
        requeued: false,
        row,
        replay: null,
        reason: `dead letter ${id} is quarantined; operator action required`,
      };
    }
    if (row.requeue_count >= MAX_REQUEUE_ATTEMPTS) {
      await sql.run(
        'UPDATE dead_letters SET status = ?, reason = ?, updated_at = ? WHERE id = ?',
        [
          'quarantined',
          `auto-quarantined after ${row.requeue_count} requeues: ${row.reason}`,
          ts,
          id,
        ],
      );
      return {
        requeued: false,
        row: await getDeadLetter(sql, id),
        replay: null,
        reason: `requeue limit ${MAX_REQUEUE_ATTEMPTS} reached; dead letter ${id} quarantined`,
      };
    }

    await sql.run(
      'UPDATE dead_letters SET status = ?, requeue_count = ?, updated_at = ? WHERE id = ?',
      ['requeued', row.requeue_count + 1, ts, id],
    );
    const updated = await getDeadLetter(sql, id) as DeadLetterRow;
    return {
      requeued: true,
      row: updated,
      replay: { type: updated.event_type, payload: JSON.parse(updated.payload_json) },
      reason: `dead letter ${id} requeued (${updated.requeue_count}/${MAX_REQUEUE_ATTEMPTS})`,
    };
  });
}

export interface QuarantineResult {
  readonly quarantined: boolean;
  readonly row: DeadLetterRow | undefined;
  readonly reason: string;
}

export async function quarantineDeadLetter(
  sql: AsyncSqlClient,
  id: string,
  detail: string,
  deps: DeadLetterDeps,
): Promise<QuarantineResult> {
  const ts = nowIso(deps);
  const changed = await sql.run(
    'UPDATE dead_letters SET status = ?, reason = ?, updated_at = ? WHERE id = ?',
    ['quarantined', detail, ts, id],
  );
  if (changed.changes === 0) {
    return { quarantined: false, row: undefined, reason: `dead letter ${id} not found` };
  }
  return {
    quarantined: true,
    row: await getDeadLetter(sql, id),
    reason: `dead letter ${id} quarantined: ${detail}`,
  };
}
