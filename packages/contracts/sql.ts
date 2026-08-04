/**
 * FROZEN CONTRACT — Gate 0. Minimal SQL surface shared by all packages.
 * Two adapters exist: SQLite (local tests / dev evidence) and Postgres (production).
 * Owner: Agent 01 Chief Architect.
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
