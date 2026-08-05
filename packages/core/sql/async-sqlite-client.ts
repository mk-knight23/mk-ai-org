/**
 * `AsyncSqlClient` over `node:sqlite`, implemented as a facade on the synchronous
 * `SqliteClient`. Every method returns an already-resolved promise: there is no real
 * asynchrony underneath, because `node:sqlite` has none.
 *
 * WHY THIS EXISTS (decision D-0012, revising D-0005). The service layer is written
 * against `AsyncSqlClient` so it can run on PostgreSQL. This adapter lets the entire
 * offline test suite exercise those async code paths against SQLite. It proves the
 * async control flow; it proves nothing about PostgreSQL wire behaviour, which stays
 * blocked on B-09.
 *
 * ---------------------------------------------------------------------------------
 * THE INTERLEAVING PROBLEM, AND WHY THERE IS A LOCK IN HERE
 * ---------------------------------------------------------------------------------
 * The synchronous `SqliteClient.transaction(fn)` was atomic for free: `fn` could not
 * yield, so nothing could run between BEGIN and COMMIT. The async signature destroys
 * that guarantee. `await fn()` yields the event loop while a transaction is OPEN on a
 * single `DatabaseSync` handle, and SQLite transactions are a property of the
 * CONNECTION, not of the caller. So without a lock, two hazards are real:
 *
 *   1. A write issued by unrelated code while a transaction is open lands INSIDE that
 *      transaction and is committed — or, worse, rolled back — with it. A rollback
 *      would silently destroy a write its author believed had succeeded.
 *   2. A second `transaction()` call entered while the first is open would observe
 *      `#depth > 0` and issue a SAVEPOINT, believing itself nested, when it is
 *      actually a sibling. The COMMIT/RELEASE ordering then unwinds incoherently.
 *
 * Neither is hypothetical: the HTTP server handles requests concurrently, so two
 * in-flight requests against one client is the normal case, not the exotic one.
 *
 * The fix has two halves, and both are needed:
 *
 *   - A FIFO mutex. An outermost transaction holds it from BEGIN to COMMIT/ROLLBACK.
 *     Every operation that is NOT part of that transaction queues behind it.
 *   - An `AsyncLocalStorage` scope. Operations issued from inside the transaction
 *     callback — including from any function it awaits — carry the transaction's
 *     frame and bypass the mutex, because they already hold it. Without this the
 *     first `await client.run(...)` inside a transaction would deadlock against its
 *     own lock.
 *
 * The frame is compared by IDENTITY against the frame currently holding the lock, so
 * a detached continuation that outlives its transaction does not inherit its
 * privileges: it sees a stale frame, fails the identity check, and correctly queues.
 *
 * WHAT THIS CHANGES FOR CALLERS: nothing about atomicity, which is what the sync
 * version guaranteed and this preserves. What it adds is waiting — a concurrent
 * operation is delayed until the open transaction finishes rather than corrupting it.
 * That matches the guarantee a single pinned PostgreSQL connection gives, which is
 * what `PgClient.transaction` does.
 *
 * KNOWN LIMITATION, stated rather than hidden: awaiting, from inside a transaction, a
 * promise for a database operation that was STARTED OUTSIDE it will deadlock — the
 * outer operation waits for the lock, the transaction holds it and waits for the
 * outer operation. No code in this repository does that, and it is a pathological
 * shape in any case, but the failure mode is a hang rather than an error, so it is
 * recorded here. `transactionDepth` and `isTransactionOpen` are exposed for tests
 * that need to observe the lock rather than infer it.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import type { AsyncSqlClient, SqlClient } from '../../contracts/sql.ts';
import { SqliteClient } from './sqlite-client.ts';
import type { SqliteClientOptions } from './sqlite-client.ts';

/**
 * A FIFO mutex. `release()` hands the lock directly to the next waiter instead of
 * clearing the flag, so waiters cannot be starved by a latecomer and there is no
 * thundering herd on wake-up.
 */
class Mutex {
  #held: boolean;
  #waiting: (() => void)[];

  constructor() {
    this.#held = false;
    this.#waiting = [];
  }

  get held(): boolean {
    return this.#held;
  }

  get waiterCount(): number {
    return this.#waiting.length;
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

/** Identity token for one outermost transaction. Compared by reference, never by value. */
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

export class AsyncSqliteClient implements AsyncSqlClient {
  #sync: SqliteClient;
  #gate: Mutex;
  #scope: AsyncLocalStorage<TransactionFrame>;
  #holder: TransactionFrame | null;
  #frameSeq: number;
  #depth: number;
  #savepointSeq: number;

  constructor(source: SqliteClient | SqliteClientOptions | string = {}) {
    this.#sync = source instanceof SqliteClient ? source : new SqliteClient(source);
    this.#gate = new Mutex();
    this.#scope = new AsyncLocalStorage<TransactionFrame>();
    this.#holder = null;
    this.#frameSeq = 0;
    this.#depth = 0;
    this.#savepointSeq = 0;
  }

  /**
   * The underlying synchronous client.
   *
   * SQLITE ONLY, and deliberately awkward to reach. It exists for the one consumer
   * that cannot be ported: `ApprovalLookup.findByTokenHash` in packages/telegram is
   * declared synchronous, so the in-process lookup in
   * packages/task-service/telegram-adapter.ts cannot await. `PgClient` has no
   * equivalent, so anything reached through here still cannot run on PostgreSQL.
   * Do not use it to escape an await.
   */
  get sync(): SqlClient {
    return this.#sync;
  }

  get location(): string {
    return this.#sync.location;
  }

  get isOpen(): boolean {
    return this.#sync.isOpen;
  }

  /** Nesting depth of open transactions. 0 means no transaction is open. */
  get transactionDepth(): number {
    return this.#depth;
  }

  /** True while an outermost transaction holds the lock. */
  get isTransactionOpen(): boolean {
    return this.#holder !== null;
  }

  /** How many operations are queued behind an open transaction. Observability for tests. */
  get queuedOperations(): number {
    return this.#gate.waiterCount;
  }

  all<T = Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<T[]> {
    return this.#exclusive(() => this.#sync.all<T>(sql, params));
  }

  get<T = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<T | undefined> {
    return this.#exclusive(() => this.#sync.get<T>(sql, params));
  }

  run(sql: string, params?: readonly unknown[]): Promise<{ changes: number }> {
    return this.#exclusive(() => this.#sync.run(sql, params));
  }

  exec(sql: string): Promise<void> {
    return this.#exclusive(() => {
      this.#sync.exec(sql);
    });
  }

  /**
   * Runs fn inside a transaction and rolls back on rejection. Nested calls — those
   * made from inside an enclosing transaction's async context — use SAVEPOINTs, so a
   * service method composes into a larger transaction without committing early.
   * Concurrent calls from outside queue rather than interleave.
   */
  async transaction<T>(fn: () => Promise<T>): Promise<T> {
    if (this.#insideOpenTransaction()) return this.#body(fn);

    await this.#gate.acquire();
    this.#frameSeq += 1;
    const frame: TransactionFrame = { id: this.#frameSeq };
    this.#holder = frame;
    try {
      return await this.#scope.run(frame, () => this.#body(fn));
    } finally {
      this.#holder = null;
      this.#gate.release();
    }
  }

  /** Idempotent: closing an already-closed client is a no-op, not an error. */
  close(): Promise<void> {
    return this.#exclusive(() => {
      this.#sync.close();
    });
  }

  /**
   * True only when the caller is running inside the async context of the transaction
   * that currently holds the lock. Identity comparison, so a leaked context from a
   * finished transaction does not match.
   */
  #insideOpenTransaction(): boolean {
    const frame = this.#scope.getStore();
    return frame !== undefined && frame === this.#holder;
  }

  /**
   * Runs one operation under the lock, unless we already hold it.
   *
   * The uncontended path deliberately does NOT await. `node:sqlite` is synchronous,
   * so when no transaction is open the work can complete in the caller's own turn
   * exactly as the sync client did, and the returned promise is already resolved.
   * That keeps the port from silently inserting event-loop yields into every read:
   * `withTimeout` in packages/reliability/timing.ts races work against a timer, and
   * gratuitous microtask hops make a check lose a race it used to win. Yielding only
   * under real contention is both faster and closer to the behaviour being preserved.
   */
  #exclusive<T>(op: () => T): Promise<T> {
    // Already inside the open transaction: we hold the lock, just run.
    if (this.#insideOpenTransaction()) return settle(op);
    // Uncontended: take the lock, run and release without ever yielding.
    if (this.#gate.tryAcquire()) {
      try {
        return settle(op);
      } finally {
        this.#gate.release();
      }
    }
    // A transaction is open and it is not ours: wait for it.
    return this.#exclusiveQueued(op);
  }

  /** Contended path: a transaction holds the lock, so wait for it. */
  async #exclusiveQueued<T>(op: () => T): Promise<T> {
    await this.#gate.acquire();
    try {
      return op();
    } finally {
      this.#gate.release();
    }
  }

  /**
   * The transaction body. Structurally identical to `SqliteClient.transaction`, with
   * `await` on the callback — deliberately so, because any divergence here is a
   * behaviour change in the one place it would be hardest to see.
   */
  async #body<T>(fn: () => Promise<T>): Promise<T> {
    const isOuter = this.#depth === 0;
    this.#savepointSeq += 1;
    const savepoint = `mk_sp_${this.#savepointSeq}`;
    this.#sync.exec(isOuter ? 'BEGIN' : `SAVEPOINT ${savepoint}`);
    this.#depth += 1;
    try {
      const result = await fn();
      this.#depth -= 1;
      this.#sync.exec(isOuter ? 'COMMIT' : `RELEASE ${savepoint}`);
      return result;
    } catch (error) {
      this.#depth -= 1;
      if (isOuter) {
        this.#sync.exec('ROLLBACK');
      } else {
        this.#sync.exec(`ROLLBACK TO ${savepoint}`);
        this.#sync.exec(`RELEASE ${savepoint}`);
      }
      throw error;
    }
  }
}

/** Convenience constructor mirroring `new SqliteClient(location)`. */
export function createAsyncSqliteClient(
  options: SqliteClientOptions | string = {},
): AsyncSqliteClient {
  return new AsyncSqliteClient(options);
}
