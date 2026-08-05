/**
 * ============================================================================
 * UNVERIFIED ADAPTER -- NOT EXECUTED BY ANY TEST IN THIS BUILD.
 * ============================================================================
 * The PostgreSQL adapter for production. The `pg` package is NOT installed in
 * this repository (zero-dependency constraint), so `createPgClient()` imports it
 * lazily at call time and will throw a clear error until someone runs:
 *
 *     pnpm add pg
 *
 * No test in packages/core opens a PostgreSQL connection. The only part of this
 * file that IS covered by tests is `rewritePlaceholders()`, which is deliberately
 * pure so it can be unit-tested without a database (see ./pg-client.test.ts).
 * Treat everything else here as reviewed-but-unrun code.
 *
 * ---------------------------------------------------------------------------
 * CONTRACT FINDING for Agent 01 (Chief Architect), raised not worked around:
 * `SqlClient` in packages/contracts/sql.ts is SYNCHRONOUS (`all` returns `T[]`).
 * `pg` exposes no synchronous API, and none can be built without blocking the
 * event loop. Therefore a truthful PostgreSQL adapter CANNOT implement
 * `SqlClient` as frozen. This file implements `AsyncSqlClient` below -- the
 * exact async mirror of `SqlClient` -- and documents the divergence rather than
 * faking a synchronous surface that would deadlock or silently return stale data.
 * Resolution options for Gate 1: (a) make `SqlClient` async and have the SQLite
 * adapter return resolved promises, or (b) keep two interfaces and require call
 * sites to be written against the async one. This is a decision for the
 * contract owner, not for C1.
 * ---------------------------------------------------------------------------
 */

import { NotSupportedError } from '../errors.ts';

/** Async mirror of the frozen SqlClient surface. See the note above. */
export interface AsyncSqlClient {
  all<T = Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<T[]>;
  get<T = Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<T | undefined>;
  run(sql: string, params?: readonly unknown[]): Promise<{ changes: number }>;
  exec(sql: string): Promise<void>;
  transaction<T>(fn: () => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

/** The method surface that any adapter, sync or async, must expose. */
export const SQL_CLIENT_METHODS = ['all', 'get', 'run', 'exec', 'transaction', 'close'] as const;

type Mode = 'code' | 'single' | 'double' | 'line-comment' | 'block-comment' | 'dollar';

/**
 * Rewrites portable `?` placeholders into PostgreSQL `$1..$n`.
 *
 * Pure, dependency-free and side-effect-free so it is unit-testable without a
 * database. `?` inside string literals, quoted identifiers, comments and
 * dollar-quoted bodies is left alone.
 *
 * LIMITATION, stated plainly: PostgreSQL's jsonb existence operators (`?`, `?|`,
 * `?&`) are indistinguishable from a placeholder at this layer. SQL passed
 * through this adapter must not use them; use `jsonb_exists()` instead.
 */
export function rewritePlaceholders(sql: string): string {
  let out = '';
  let mode: Mode = 'code';
  let dollarTag = '';
  let index = 0;
  let i = 0;

  while (i < sql.length) {
    const ch = sql[i] as string;
    const next = sql[i + 1] ?? '';

    if (mode === 'line-comment') {
      out += ch;
      if (ch === '\n') mode = 'code';
      i += 1;
      continue;
    }
    if (mode === 'block-comment') {
      out += ch;
      if (ch === '*' && next === '/') {
        out += next;
        i += 2;
        mode = 'code';
        continue;
      }
      i += 1;
      continue;
    }
    if (mode === 'single') {
      out += ch;
      if (ch === "'" && next === "'") {
        out += next;
        i += 2;
        continue;
      }
      if (ch === "'") mode = 'code';
      i += 1;
      continue;
    }
    if (mode === 'double') {
      out += ch;
      if (ch === '"') mode = 'code';
      i += 1;
      continue;
    }
    if (mode === 'dollar') {
      if (sql.startsWith(dollarTag, i)) {
        out += dollarTag;
        i += dollarTag.length;
        mode = 'code';
        continue;
      }
      out += ch;
      i += 1;
      continue;
    }

    if (ch === '-' && next === '-') {
      out += '--';
      i += 2;
      mode = 'line-comment';
      continue;
    }
    if (ch === '/' && next === '*') {
      out += '/*';
      i += 2;
      mode = 'block-comment';
      continue;
    }
    if (ch === "'") {
      out += ch;
      mode = 'single';
      i += 1;
      continue;
    }
    if (ch === '"') {
      out += ch;
      mode = 'double';
      i += 1;
      continue;
    }
    if (ch === '$') {
      const tag = /^\$[A-Za-z_]*\$/.exec(sql.slice(i));
      if (tag) {
        dollarTag = tag[0];
        out += dollarTag;
        i += dollarTag.length;
        mode = 'dollar';
        continue;
      }
    }
    if (ch === '?') {
      index += 1;
      out += `$${index}`;
      i += 1;
      continue;
    }
    out += ch;
    i += 1;
  }

  return out;
}

/** Number of placeholders `rewritePlaceholders` would substitute. */
export function countPlaceholders(sql: string): number {
  const matches = rewritePlaceholders(sql).match(/\$\d+/g);
  return matches === null ? 0 : matches.length;
}

/** Minimal structural view of the parts of `pg` this adapter uses. */
interface PgQueryResult {
  readonly rows: Record<string, unknown>[];
  readonly rowCount: number | null;
}
interface PgPoolClient {
  query(sql: string, params?: readonly unknown[]): Promise<PgQueryResult>;
  release(): void;
}
interface PgPool {
  connect(): Promise<PgPoolClient>;
  query(sql: string, params?: readonly unknown[]): Promise<PgQueryResult>;
  end(): Promise<void>;
}

/**
 * UNVERIFIED. Wraps a `pg` Pool. Never executed by a test in this build.
 * Transactions pin a single connection for the duration of `fn`.
 */
export class PgClient implements AsyncSqlClient {
  #pool: PgPool;
  #pinned: PgPoolClient | null;
  #depth: number;
  #savepointSeq: number;

  constructor(pool: PgPool) {
    this.#pool = pool;
    this.#pinned = null;
    this.#depth = 0;
    this.#savepointSeq = 0;
  }

  async #query(sql: string, params?: readonly unknown[]): Promise<PgQueryResult> {
    const text = rewritePlaceholders(sql);
    const values = params === undefined ? [] : [...params];
    const target = this.#pinned ?? this.#pool;
    return target.query(text, values);
  }

  async all<T = Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<T[]> {
    const result = await this.#query(sql, params);
    return result.rows as T[];
  }

  async get<T = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<T | undefined> {
    const rows = await this.all<T>(sql, params);
    return rows.length === 0 ? undefined : rows[0];
  }

  async run(sql: string, params?: readonly unknown[]): Promise<{ changes: number }> {
    const result = await this.#query(sql, params);
    return { changes: result.rowCount ?? 0 };
  }

  async exec(sql: string): Promise<void> {
    const target = this.#pinned ?? this.#pool;
    await target.query(sql);
  }

  async transaction<T>(fn: () => Promise<T>): Promise<T> {
    const isOuter = this.#depth === 0;
    if (isOuter) this.#pinned = await this.#pool.connect();
    const pinned = this.#pinned;
    if (pinned === null) throw new NotSupportedError('transaction lost its pinned connection');
    this.#savepointSeq += 1;
    const savepoint = `mk_sp_${this.#savepointSeq}`;
    await pinned.query(isOuter ? 'BEGIN' : `SAVEPOINT ${savepoint}`);
    this.#depth += 1;
    try {
      const result = await fn();
      this.#depth -= 1;
      await pinned.query(isOuter ? 'COMMIT' : `RELEASE SAVEPOINT ${savepoint}`);
      return result;
    } catch (error) {
      this.#depth -= 1;
      await pinned.query(isOuter ? 'ROLLBACK' : `ROLLBACK TO SAVEPOINT ${savepoint}`);
      throw error;
    } finally {
      if (isOuter) {
        pinned.release();
        this.#pinned = null;
      }
    }
  }

  async close(): Promise<void> {
    await this.#pool.end();
  }
}

/**
 * UNVERIFIED. Lazily imports `pg` so this module stays loadable with zero
 * dependencies installed. Throws a precise, actionable error when `pg` is absent.
 */
export async function createPgClient(connectionString: string): Promise<PgClient> {
  let pgModule: { Pool: new (config: { connectionString: string }) => PgPool };
  try {
    // @ts-expect-error `pg` is deliberately not installed (D-0001 zero-dependency stack, blocker B-10); delete this line when it is, because the suppression will then itself become an error.
    pgModule = (await import('pg')) as unknown as {
      Pool: new (config: { connectionString: string }) => PgPool;
    };
  } catch (cause) {
    throw new NotSupportedError(
      'the "pg" package is not installed; run `pnpm add pg` before using PgClient. ' +
        'This adapter is unverified: no test in this build exercises it.',
    );
  }
  return new PgClient(new pgModule.Pool({ connectionString }));
}
