/**
 * SqlClient adapter over node:sqlite. Owner: Team I (reliability).
 *
 * SCOPE: local development and the deterministic test suite. Production uses the
 * Postgres adapter owned by core; this file exists so reliability durability
 * (dead letters, emergency-stop flags, backup manifests) is provable without a
 * database server. It implements the frozen `SqlClient` contract exactly, so the
 * same reliability code runs unchanged against Postgres.
 */

import { DatabaseSync } from 'node:sqlite';
import type { SqlClient } from '../contracts/sql.ts';

/** node:sqlite returns null-prototype rows; normalise so assert.deepStrictEqual works. */
function plain<T>(row: unknown): T {
  return { ...(row as Record<string, unknown>) } as T;
}

export function createSqliteClient(location: string = ':memory:'): SqlClient {
  const db = new DatabaseSync(location);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA foreign_keys = ON');

  let depth = 0;
  let closed = false;

  return {
    all<T = Record<string, unknown>>(sql: string, params: readonly unknown[] = []): T[] {
      const rows = db.prepare(sql).all(...(params as never[]));
      return rows.map((r) => plain<T>(r));
    },

    get<T = Record<string, unknown>>(sql: string, params: readonly unknown[] = []): T | undefined {
      const row = db.prepare(sql).get(...(params as never[]));
      return row === undefined ? undefined : plain<T>(row);
    },

    run(sql: string, params: readonly unknown[] = []): { changes: number } {
      const res = db.prepare(sql).run(...(params as never[]));
      return { changes: Number(res.changes) };
    },

    exec(sql: string): void {
      db.exec(sql);
    },

    transaction<T>(fn: () => T): T {
      // Nested calls join the outer transaction rather than opening a second one.
      if (depth > 0) return fn();
      depth += 1;
      db.exec('BEGIN');
      try {
        const out = fn();
        db.exec('COMMIT');
        return out;
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      } finally {
        depth -= 1;
      }
    },

    /** Idempotent: shutdown and recovery paths legitimately call close() twice. */
    close(): void {
      if (closed) return;
      closed = true;
      db.close();
    },
  };
}
