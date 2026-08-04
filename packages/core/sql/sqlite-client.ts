/**
 * SqlClient over `node:sqlite`. This is the adapter every test in this package
 * actually runs against, and the adapter used for local development evidence.
 *
 * Production uses PostgreSQL; see ./pg-client.ts for that adapter's status.
 */

import { DatabaseSync } from 'node:sqlite';
import type { SqlClient } from '../../contracts/sql.ts';
import { BindTypeError } from '../errors.ts';

export interface SqliteClientOptions {
  /** File path, or ':memory:' for an ephemeral database. */
  readonly location?: string;
  /** Foreign keys are ON by default; only disable for a deliberate repair task. */
  readonly foreignKeys?: boolean;
}

/**
 * Converts a JS value into something SQLite can bind.
 * Booleans and Dates are normalised rather than rejected because the schema
 * stores them as INTEGER/TEXT. Everything else non-primitive is refused loudly:
 * silently JSON-encoding an object here would hide real bugs.
 */
export function toBindValue(value: unknown): null | string | number | bigint | Uint8Array {
  if (value === undefined || value === null) return null;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'bigint') {
    return value;
  }
  if (value instanceof Uint8Array) return value;
  throw new BindTypeError(
    `cannot bind ${typeof value} to SQLite; serialise it before calling the SqlClient`,
  );
}

function bind(params: readonly unknown[] | undefined): (null | string | number | bigint | Uint8Array)[] {
  return (params ?? []).map(toBindValue);
}

export class SqliteClient implements SqlClient {
  #db: DatabaseSync;
  #location: string;
  #depth: number;
  #savepointSeq: number;
  #open: boolean;

  constructor(options: SqliteClientOptions | string = {}) {
    const opts: SqliteClientOptions = typeof options === 'string' ? { location: options } : options;
    this.#location = opts.location ?? ':memory:';
    this.#db = new DatabaseSync(this.#location);
    this.#depth = 0;
    this.#savepointSeq = 0;
    this.#open = true;
    this.#db.exec(`PRAGMA foreign_keys = ${opts.foreignKeys === false ? 'OFF' : 'ON'}`);
  }

  get location(): string {
    return this.#location;
  }

  get isOpen(): boolean {
    return this.#open;
  }

  /** Nesting depth of open transactions. 0 means no transaction is open. */
  get transactionDepth(): number {
    return this.#depth;
  }

  all<T = Record<string, unknown>>(sql: string, params?: readonly unknown[]): T[] {
    return this.#db.prepare(sql).all(...bind(params)) as T[];
  }

  get<T = Record<string, unknown>>(sql: string, params?: readonly unknown[]): T | undefined {
    const row = this.#db.prepare(sql).get(...bind(params));
    return row === undefined ? undefined : (row as T);
  }

  run(sql: string, params?: readonly unknown[]): { changes: number } {
    const result = this.#db.prepare(sql).run(...bind(params));
    return { changes: Number(result.changes) };
  }

  exec(sql: string): void {
    this.#db.exec(sql);
  }

  /**
   * Runs fn inside a transaction and rolls back on throw. Nested calls use
   * SAVEPOINTs so a service method can be composed into a larger transaction
   * without silently committing early.
   */
  transaction<T>(fn: () => T): T {
    const isOuter = this.#depth === 0;
    this.#savepointSeq += 1;
    const savepoint = `mk_sp_${this.#savepointSeq}`;
    this.#db.exec(isOuter ? 'BEGIN' : `SAVEPOINT ${savepoint}`);
    this.#depth += 1;
    try {
      const result = fn();
      this.#depth -= 1;
      this.#db.exec(isOuter ? 'COMMIT' : `RELEASE ${savepoint}`);
      return result;
    } catch (error) {
      this.#depth -= 1;
      if (isOuter) {
        this.#db.exec('ROLLBACK');
      } else {
        this.#db.exec(`ROLLBACK TO ${savepoint}`);
        this.#db.exec(`RELEASE ${savepoint}`);
      }
      throw error;
    }
  }

  /** Idempotent: closing an already-closed client is a no-op, not an error. */
  close(): void {
    if (!this.#open) return;
    this.#open = false;
    this.#db.close();
  }
}
