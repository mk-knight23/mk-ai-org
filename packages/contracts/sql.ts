/**
 * FROZEN CONTRACT — Gate 0. Minimal SQL surface shared by all packages.
 * Two adapters exist: SQLite (local tests / dev evidence) and Postgres (production).
 * Owner: Agent 01 Chief Architect.
 */

/**
 * Synchronous surface, backed by `node:sqlite`. This is what the Phase 1 services are written
 * against and what every test in this repository exercises.
 *
 * IMPORTANT — see coordination/decisions/0005-sqlclient-sync-async-split.md. This interface
 * CANNOT be implemented against PostgreSQL: node-postgres has no synchronous API and a truthful
 * one cannot exist without blocking the event loop. Production on Postgres therefore requires
 * porting the service layer to `AsyncSqlClient` below. That port has NOT been done, so the
 * Phase 1 core runs on SQLite only. This is tracked as blocker B-10 and is deliberately recorded
 * here, at the point of the flaw, rather than only in a document nobody reads.
 */
export interface SqlClient {
  /** Parameterized query. Placeholders are always `?` at this layer; the Postgres adapter rewrites to $n. */
  all<T = Record<string, unknown>>(sql: string, params?: readonly unknown[]): T[];
  get<T = Record<string, unknown>>(sql: string, params?: readonly unknown[]): T | undefined;
  run(sql: string, params?: readonly unknown[]): { changes: number };
  exec(sql: string): void;
  /** Runs fn inside a transaction; rolls back on throw. */
  transaction<T>(fn: () => T): T;
  close(): void;
}

/**
 * The production surface. Exact async mirror of `SqlClient`, implementable against Postgres.
 * Adopted as an additive contract change so the Postgres adapter can be honest about its shape
 * instead of pretending to be synchronous.
 */
export interface AsyncSqlClient {
  all<T = Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<T[]>;
  get<T = Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<T | undefined>;
  run(sql: string, params?: readonly unknown[]): Promise<{ changes: number }>;
  exec(sql: string): Promise<void>;
  transaction<T>(fn: () => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export const SERVICE_PORTS = Object.freeze({
  postgres: 5432,
  litellm: 4000,
  n8n: 5678,
  openclaw: 8787,
  task_service: 8080,
  coolify: 8000,
});

/** Docker network names. Only the edge network is reachable from outside. */
export const NETWORKS = Object.freeze({
  edge: 'mk-edge',
  internal: 'mk-internal',
});
