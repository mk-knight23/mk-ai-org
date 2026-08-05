/**
 * `AsyncSqlClient` adapter over node:sqlite. Owner: Team I (reliability).
 *
 * The async counterpart of ./sqlite-client.ts, added for the D-0012 port. Same scope:
 * local development and the deterministic test suite, so reliability durability (dead
 * letters, emergency-stop flags, backup manifests) stays provable without a database
 * server. Production uses the Postgres adapter owned by core.
 *
 * TRANSACTION SEMANTICS ARE THIS PACKAGE'S, NOT CORE'S. `SqliteClient` in
 * packages/core nests with SAVEPOINTs; this adapter has always had a nested call JOIN
 * the enclosing transaction instead. That difference is preserved deliberately —
 * changing it here would be a behaviour change smuggled inside a signature change.
 *
 * WHY THERE IS A LOCK, and why it is duplicated:
 * `await` inside a transaction callback yields the event loop while a transaction is
 * open on a single connection, so an unrelated write can land inside — and be rolled
 * back with — a transaction it has nothing to do with. The mutex serialises outside
 * work behind an open transaction; the AsyncLocalStorage frame lets the transaction's
 * own operations through so they do not deadlock against their own lock. The reasoning
 * is set out in full in packages/core/sql/async-sqlite-client.ts.
 *
 * That primitive is duplicated here rather than imported because packages/reliability
 * deliberately depends on NOTHING outside packages/contracts, and importing core to
 * save sixty lines would trade an architectural property for a small one. If you change
 * the locking behaviour in one file, change it in the other.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { DatabaseSync } from 'node:sqlite';
import type { AsyncSqlClient } from '../contracts/sql.ts';

/** node:sqlite returns null-prototype rows; normalise so assert.deepStrictEqual works. */
function plain<T>(row: unknown): T {
  return { ...(row as Record<string, unknown>) } as T;
}

/** FIFO mutex. `release` hands the lock to the next waiter rather than clearing it. */
class Mutex {
  #held: boolean;
  #waiting: (() => void)[];

  constructor() {
    this.#held = false;
    this.#waiting = [];
  }

  /** Takes the lock without yielding, or reports that it is held. */
  tryAcquire(): boolean {
    if (this.#held) return false;
    this.#held = true;
    return true;
  }

  acquire(): Promise<void> {
    if (this.tryAcquire()) return Promise.resolve();
    return new Promise<void>((resolve) => {
      this.#waiting.push(resolve);
    });
  }

  release(): void {
    const next = this.#waiting.shift();
    if (next === undefined) {
      this.#held = false;
      return;
    }
    next();
  }
}

interface TransactionFrame {
  readonly id: number;
}

/** Runs `op` now and wraps its outcome in an already-settled promise. */
function settle<T>(op: () => T): Promise<T> {
  try {
    return Promise.resolve(op());
  } catch (error) {
    return Promise.reject(error);
  }
}

export function createAsyncSqliteClient(location: string = ':memory:'): AsyncSqlClient {
  const db = new DatabaseSync(location);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA foreign_keys = ON');

  const gate = new Mutex();
  const scope = new AsyncLocalStorage<TransactionFrame>();
  let holder: TransactionFrame | null = null;
  let frameSeq = 0;
  let depth = 0;
  let closed = false;

  /** True only inside the async context of the transaction currently holding the lock. */
  const inside = (): boolean => {
    const frame = scope.getStore();
    return frame !== undefined && frame === holder;
  };

  /** Contended path: a transaction holds the lock, so wait for it. */
  const queued = async <T>(op: () => T): Promise<T> => {
    await gate.acquire();
    try {
      return op();
    } finally {
      gate.release();
    }
  };

  /**
   * Runs one operation under the lock, unless this caller already holds it.
   *
   * The uncontended path deliberately does NOT await. node:sqlite is synchronous, so
   * with no transaction open the work completes in the caller's own turn exactly as
   * the sync adapter did. That matters beyond speed: `withTimeout` in ./timing.ts
   * races work against a timer, and inserting gratuitous microtask hops makes a health
   * check lose a race it used to win. Yield only under real contention.
   */
  const exclusive = <T>(op: () => T): Promise<T> => {
    if (inside()) return settle(op);
    if (gate.tryAcquire()) {
      try {
        return settle(op);
      } finally {
        gate.release();
      }
    }
    return queued(op);
  };

  return {
    all<T = Record<string, unknown>>(
      sql: string,
      params: readonly unknown[] = [],
    ): Promise<T[]> {
      return exclusive(() => db.prepare(sql).all(...(params as never[])).map((r) => plain<T>(r)));
    },

    get<T = Record<string, unknown>>(
      sql: string,
      params: readonly unknown[] = [],
    ): Promise<T | undefined> {
      return exclusive(() => {
        const row = db.prepare(sql).get(...(params as never[]));
        return row === undefined ? undefined : plain<T>(row);
      });
    },

    run(sql: string, params: readonly unknown[] = []): Promise<{ changes: number }> {
      return exclusive(() => {
        const res = db.prepare(sql).run(...(params as never[]));
        return { changes: Number(res.changes) };
      });
    },

    exec(sql: string): Promise<void> {
      return exclusive(() => {
        db.exec(sql);
      });
    },

    async transaction<T>(fn: () => Promise<T>): Promise<T> {
      // Nested calls join the outer transaction rather than opening a second one.
      if (inside()) return fn();

      await gate.acquire();
      frameSeq += 1;
      const frame: TransactionFrame = { id: frameSeq };
      holder = frame;
      try {
        return await scope.run(frame, async () => {
          depth += 1;
          db.exec('BEGIN');
          try {
            const out = await fn();
            db.exec('COMMIT');
            return out;
          } catch (err) {
            db.exec('ROLLBACK');
            throw err;
          } finally {
            depth -= 1;
          }
        });
      } finally {
        holder = null;
        gate.release();
      }
    },

    /** Idempotent: shutdown and recovery paths legitimately call close() twice. */
    close(): Promise<void> {
      return exclusive(() => {
        if (closed) return;
        closed = true;
        db.close();
      });
    },
  };
}
