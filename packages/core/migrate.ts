/**
 * Schema migration runner.
 *
 * There is exactly one schema source: sql/schema.sql (PostgreSQL). For SQLite it
 * is translated by toSqlite() at apply time. Applied migrations are recorded with
 * the sha256 of the PostgreSQL source, so editing an already-applied schema file
 * is detected as drift instead of silently diverging between environments.
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { AsyncSqlClient } from '../contracts/sql.ts';
import { sha256Hex } from './canonical-json.ts';
import { SchemaDriftError } from './errors.ts';
import { toSqlite } from './sql/dialect.ts';
import type { Dialect } from './sql/dialect.ts';

export const SCHEMA_PATH = path.join(import.meta.dirname, 'sql', 'schema.sql');

/** Bump with a NEW version string whenever the schema changes. Never edit an applied one. */
export const MIGRATION_VERSION = '001_initial_schema';

const MIGRATIONS_TABLE = `
  CREATE TABLE IF NOT EXISTS schema_migrations (
    version    TEXT PRIMARY KEY,
    checksum   TEXT NOT NULL,
    dialect    TEXT NOT NULL,
    applied_at TEXT NOT NULL
  )
`;

export interface MigrateOptions {
  readonly dialect?: Dialect;
  /** Override the DDL source. Used by tests to simulate drift. */
  readonly ddl?: string;
  readonly version?: string;
  readonly now?: () => string;
}

export interface MigrationResult {
  readonly version: string;
  readonly checksum: string;
  readonly dialect: Dialect;
  /** false when this version was already recorded, i.e. the run was a no-op. */
  readonly applied: boolean;
}

export function readSchemaSource(): string {
  return readFileSync(SCHEMA_PATH, 'utf8');
}

/** The DDL that will actually be executed for a dialect. */
export function ddlForDialect(source: string, dialect: Dialect): string {
  return dialect === 'sqlite' ? toSqlite(source) : source;
}

/**
 * Applies the schema if it has not been applied yet. Safe to call on every boot.
 * Throws SchemaDriftError when the recorded checksum disagrees with the file.
 */
export async function migrate(
  client: AsyncSqlClient,
  options: MigrateOptions = {},
): Promise<MigrationResult> {
  const dialect: Dialect = options.dialect ?? 'sqlite';
  const version = options.version ?? MIGRATION_VERSION;
  const source = options.ddl ?? readSchemaSource();
  const checksum = sha256Hex(source);
  const now = options.now ?? ((): string => new Date().toISOString());

  await client.exec(MIGRATIONS_TABLE);

  const existing = await client.get<{ version: string; checksum: string }>(
    'SELECT version, checksum FROM schema_migrations WHERE version = ?',
    [version],
  );

  if (existing !== undefined) {
    if (existing.checksum !== checksum) {
      throw new SchemaDriftError(version, existing.checksum, checksum);
    }
    return { version, checksum, dialect, applied: false };
  }

  const ddl = ddlForDialect(source, dialect);
  await client.transaction(async () => {
    await client.exec(ddl);
    await client.run(
      'INSERT INTO schema_migrations (version, checksum, dialect, applied_at) VALUES (?, ?, ?, ?)',
      [version, checksum, dialect, now()],
    );
  });

  return { version, checksum, dialect, applied: true };
}

export async function appliedMigrations(
  client: AsyncSqlClient,
): Promise<{ version: string; checksum: string; dialect: string; applied_at: string }[]> {
  return client.all('SELECT version, checksum, dialect, applied_at FROM schema_migrations ORDER BY version');
}
