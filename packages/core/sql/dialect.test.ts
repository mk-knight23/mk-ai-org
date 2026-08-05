/**
 * The anti-drift suite.
 *
 * schema.sql is the only schema. These tests prove that (a) the SQLite translation
 * of it produces every table and index the PostgreSQL DDL declares, and (b) every
 * enumerated CHECK constraint still matches the frozen contract it came from. If
 * either drifts, the build fails here rather than in production.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { TASK_STATES, INTENTS, RISK_LEVELS, WORKERS } from '../../contracts/task.ts';
import { EVENT_TYPES } from '../../contracts/events.ts';
import { ACTIONS_REQUIRING_APPROVAL, APPROVAL_STATES } from '../../contracts/approval.ts';
import { ALLOWED_PROVIDERS } from '../../contracts/models.ts';
import { EMBEDDING_DIMENSIONS, MEMORY_SENSITIVITY } from '../memory-policy.ts';
import {
  CREDENTIAL_STATUS,
  INTEGRATION_CLASSIFICATIONS,
  PRESENCE_STATUS,
} from '../integration-policy.ts';
import { readSchemaSource } from '../migrate.ts';
import {
  POSTGRES_EXTENSIONS,
  SQLITE_UNSUPPORTED_INDEXES,
  extractCheckValues,
  extractExtensionNames,
  extractIndexNames,
  extractTableNames,
  isPostgresOnlyStatement,
  rewriteTypes,
  splitStatements,
  toSqlite,
} from './dialect.ts';
import { SqliteClient } from './sqlite-client.ts';

const POSTGRES_DDL = readSchemaSource();

function sqliteNames(client: SqliteClient, kind: 'table' | 'index'): string[] {
  return client
    .all<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = ? AND name NOT LIKE 'sqlite_%' ORDER BY name",
      [kind],
    )
    .map((row) => row.name);
}

test('every table declared in the Postgres DDL exists in the translated SQLite database', () => {
  // Arrange
  const client = new SqliteClient(':memory:');
  const expected = extractTableNames(POSTGRES_DDL);

  // Act
  client.exec(toSqlite(POSTGRES_DDL));
  const actual = sqliteNames(client, 'table');

  // Assert
  assert.ok(expected.length >= 8, `expected at least 8 tables, DDL declares ${expected.length}`);
  for (const table of expected) {
    assert.ok(actual.includes(table), `table "${table}" is missing from the SQLite database`);
  }
  // No table may be excluded from translation. Zero tolerance, no allow-list.
  assert.deepEqual(
    expected.filter((table) => !actual.includes(table)),
    [],
  );
  client.close();
});

test('every index declared in the Postgres DDL exists in SQLite except the declared exclusions', () => {
  // Arrange
  const client = new SqliteClient(':memory:');
  const declared = extractIndexNames(POSTGRES_DDL);
  const mustExist = declared.filter((name) => !SQLITE_UNSUPPORTED_INDEXES.includes(name));

  // Act
  client.exec(toSqlite(POSTGRES_DDL));
  const actual = sqliteNames(client, 'index');

  // Assert
  assert.ok(declared.length >= 21, `expected at least 21 indexes, DDL declares ${declared.length}`);
  for (const index of mustExist) {
    assert.ok(actual.includes(index), `index "${index}" is missing from the SQLite database`);
  }
  // The set actually missing must EQUAL the declared exclusion list. This is what stops
  // the drift test from silently tolerating a newly dropped index: adding one to the
  // schema that the translator mishandles fails here until it is declared and justified.
  assert.deepEqual(
    declared.filter((name) => !actual.includes(name)),
    [...SQLITE_UNSUPPORTED_INDEXES],
    'the indexes missing from SQLite must be exactly the declared exclusions',
  );
  client.close();
});

test('each declared SQLite index exclusion really is declared in the Postgres DDL', () => {
  // Arrange: guards against the exclusion list rotting into a list of dead names that
  // would mask a genuinely missing index.
  const declared = extractIndexNames(POSTGRES_DDL);

  // Act / Assert
  assert.equal(SQLITE_UNSUPPORTED_INDEXES.length, 1);
  for (const excluded of SQLITE_UNSUPPORTED_INDEXES) {
    assert.ok(
      declared.includes(excluded),
      `"${excluded}" is excluded from SQLite but no longer exists in schema.sql`,
    );
  }
  assert.deepEqual([...SQLITE_UNSUPPORTED_INDEXES], ['idx_memory_embedding_hnsw']);
});

test('the pgvector ANN index is present in Postgres DDL and absent from the SQLite output', () => {
  // Act
  const translated = toSqlite(POSTGRES_DDL);

  // Assert: the object exists upstream...
  assert.match(POSTGRES_DDL, /CREATE INDEX IF NOT EXISTS idx_memory_embedding_hnsw/);
  assert.match(POSTGRES_DDL, /USING hnsw \(embedding vector_cosine_ops\)/);
  // ...and is explicitly, verifiably gone downstream.
  for (const marker of ['idx_memory_embedding_hnsw', 'USING hnsw', 'vector_cosine_ops', 'ivfflat']) {
    assert.ok(!translated.includes(marker), `translated DDL still contains "${marker}"`);
  }
});

test('both required Postgres extensions are declared and both are stripped for SQLite', () => {
  // Act
  const declared = extractExtensionNames(POSTGRES_DDL);
  const translated = toSqlite(POSTGRES_DDL);

  // Assert
  assert.deepEqual(declared, [...POSTGRES_EXTENSIONS]);
  assert.ok(declared.includes('vector'), 'pgvector must be created for the embedding column');
  assert.ok(!translated.includes('CREATE EXTENSION'), 'SQLite has no extension mechanism');
});

test('the embedding column dimension in schema.sql matches EMBEDDING_DIMENSIONS', () => {
  // Act / Assert: one source of truth for the vector width.
  assert.match(POSTGRES_DDL, new RegExp(`embedding\\s+vector\\(${EMBEDDING_DIMENSIONS}\\)`));
  assert.equal(EMBEDDING_DIMENSIONS, 1024);
});

test('the vector column degrades to a BLOB that exists and is nullable in SQLite', () => {
  // Arrange
  const client = new SqliteClient(':memory:');
  client.exec(toSqlite(POSTGRES_DDL));

  // Act
  // `notnull` is a SQLite keyword, so the pragma column must be quoted.
  const columns = client.all<{ name: string; type: string; notnull: number }>(
    `SELECT name, type, "notnull" FROM pragma_table_info('memory_records')`,
  );
  const embedding = columns.find((column) => column.name === 'embedding');

  // Assert
  assert.notEqual(embedding, undefined, 'the embedding column must survive translation');
  assert.equal(embedding?.type, 'BLOB');
  assert.equal(embedding?.notnull, 0, 'embedding must stay nullable: no provider exists yet');
  // And a row really is insertable without one.
  client.run(
    `INSERT INTO memory_records (id, project, content, provenance, confidence, sensitivity, created_by, created_at)
     VALUES ('m1', 'abi', 'c', 'p', 0.5, 'internal', 'op', '2026-08-04T09:00:00.000Z')`,
  );
  const stored = client.get<{ embedding: unknown }>(
    'SELECT embedding FROM memory_records WHERE id = ?',
    ['m1'],
  );
  assert.equal(stored?.embedding, null);
  client.close();
});

test('translation strips every Postgres-only statement and keeps every DDL statement', () => {
  // Arrange
  const all = splitStatements(POSTGRES_DDL);

  // Act
  const translated = toSqlite(POSTGRES_DDL);
  const stripped = all.filter(isPostgresOnlyStatement);

  // Assert
  assert.ok(stripped.length > 20, `expected the least-privilege section to be stripped, got ${stripped.length}`);
  for (const marker of [
    'GRANT ',
    'REVOKE ',
    'CREATE POLICY',
    'CREATE ROLE',
    'CREATE RULE',
    'ROW LEVEL SECURITY',
    'CREATE EXTENSION',
  ]) {
    assert.ok(!translated.includes(marker), `translated DDL still contains "${marker}"`);
  }
  for (const marker of ['CREATE TABLE IF NOT EXISTS tasks', 'CREATE INDEX IF NOT EXISTS idx_tasks_state']) {
    assert.ok(translated.includes(marker), `translated DDL lost "${marker}"`);
  }
});

test('translation removes every Postgres-only type and function from the output', () => {
  // Act
  const translated = toSqlite(POSTGRES_DDL);

  // Assert
  for (const banned of [
    'TIMESTAMPTZ',
    'JSONB',
    'UUID',
    'NUMERIC',
    'BOOLEAN',
    'gen_random_uuid',
    'now()',
    'vector(',
  ]) {
    assert.ok(!translated.includes(banned), `translated DDL still contains "${banned}"`);
  }
});

test('rewriteTypes maps each Postgres type and default to a SQLite equivalent', () => {
  // Arrange / Act / Assert
  assert.equal(rewriteTypes('created_at TIMESTAMPTZ NOT NULL'), 'created_at TEXT NOT NULL');
  assert.equal(rewriteTypes('payload JSONB NOT NULL'), 'payload TEXT NOT NULL');
  assert.equal(rewriteTypes('id UUID PRIMARY KEY'), 'id TEXT PRIMARY KEY');
  assert.equal(rewriteTypes('usd NUMERIC(12,6) NOT NULL'), 'usd REAL NOT NULL');
  assert.equal(rewriteTypes('confidence NUMERIC(4,3)'), 'confidence REAL');
  assert.equal(rewriteTypes('embedding vector(1024)'), 'embedding BLOB');
  assert.equal(rewriteTypes('embedding vector( 768 )'), 'embedding BLOB');
  assert.equal(rewriteTypes('ok BOOLEAN NOT NULL DEFAULT FALSE'), 'ok INTEGER NOT NULL DEFAULT 0');
  assert.equal(rewriteTypes('ok BOOLEAN NOT NULL DEFAULT TRUE'), 'ok INTEGER NOT NULL DEFAULT 1');
  assert.equal(
    rewriteTypes('id UUID DEFAULT gen_random_uuid()'),
    'id TEXT DEFAULT (lower(hex(randomblob(16))))',
  );
  assert.equal(
    rewriteTypes('at TIMESTAMPTZ DEFAULT now()'),
    "at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))",
  );
});

test('boolean defaults translated by toSqlite actually store 0 and 1', () => {
  // Arrange
  const client = new SqliteClient(':memory:');
  client.exec(toSqlite(POSTGRES_DDL));

  // Act
  client.run("INSERT INTO integrations (component) VALUES ('telegram-bot')");
  const row = client.get<{ verified_local: number; verified_production: number }>(
    'SELECT verified_local, verified_production FROM integrations WHERE component = ?',
    ['telegram-bot'],
  );

  // Assert
  assert.notEqual(row, undefined);
  assert.equal(row?.verified_local, 0);
  assert.equal(row?.verified_production, 0);
  client.close();
});

test('gen_random_uuid translation yields a distinct id per inserted row', () => {
  // Arrange
  const client = new SqliteClient(':memory:');
  client.exec(toSqlite(POSTGRES_DDL));

  // Act
  client.run("INSERT INTO integrations (component) VALUES ('a')");
  client.run(
    "INSERT INTO dead_letters (event_type, failure_reason) VALUES ('task.received', 'boom')",
  );
  client.run(
    "INSERT INTO dead_letters (event_type, failure_reason) VALUES ('task.received', 'boom')",
  );
  const ids = client.all<{ id: string }>('SELECT id FROM dead_letters').map((r) => r.id);

  // Assert
  assert.equal(ids.length, 2);
  assert.notEqual(ids[0], ids[1]);
  assert.match(ids[0] as string, /^[0-9a-f]{32}$/);
  client.close();
});

test('splitStatements ignores semicolons inside strings and comments', () => {
  // Arrange
  const ddl = `
    -- a comment with a ; semicolon
    CREATE TABLE t (a TEXT DEFAULT 'x;y');
    /* block ; comment */
    CREATE INDEX i ON t (a);
  `;

  // Act
  const statements = splitStatements(ddl);

  // Assert
  assert.equal(statements.length, 2);
  assert.ok((statements[0] as string).includes("'x;y'"));
  assert.ok((statements[1] as string).startsWith('CREATE INDEX'));
});

const CHECK_PARITY: readonly (readonly [string, readonly string[]])[] = [
  ['tasks_state_valid', TASK_STATES],
  ['tasks_intent_valid', INTENTS],
  ['tasks_risk_valid', RISK_LEVELS],
  ['tasks_worker_valid', WORKERS],
  ['tasks_source_valid', ['telegram', 'n8n', 'cron', 'api']],
  ['task_events_type_valid', EVENT_TYPES],
  ['audit_log_type_valid', EVENT_TYPES],
  ['approvals_action_valid', ACTIONS_REQUIRING_APPROVAL],
  ['approvals_state_valid', APPROVAL_STATES],
  ['cost_ledger_provider_valid', ALLOWED_PROVIDERS],
  ['memory_sensitivity_valid', MEMORY_SENSITIVITY],
  ['integrations_ui_status_valid', PRESENCE_STATUS],
  ['integrations_backend_status_valid', PRESENCE_STATUS],
  ['integrations_credential_status_valid', CREDENTIAL_STATUS],
  ['integrations_classification_valid', INTEGRATION_CLASSIFICATIONS],
];

for (const [constraintName, contractValues] of CHECK_PARITY) {
  test(`CHECK constraint ${constraintName} matches its contract value list exactly`, () => {
    // Act
    const inDdl = extractCheckValues(POSTGRES_DDL, constraintName);

    // Assert
    assert.deepEqual(
      inDdl,
      [...contractValues],
      `${constraintName} in schema.sql has drifted from its source of truth`,
    );
  });
}

test('the state CHECK constraint is actually enforced by the database', () => {
  // Arrange
  const client = new SqliteClient(':memory:');
  client.exec(toSqlite(POSTGRES_DDL));

  // Act / Assert
  assert.throws( // sync-ok: SqliteClient is the synchronous client; its run/transaction return values, not promises
    () =>
      client.run(
        `INSERT INTO tasks (id, operator, source, intent, risk, goal, state, idempotency_key, created_at, updated_at)
         VALUES ('t1','op','telegram','research','low','g','not_a_real_state','k1','2026-08-04','2026-08-04')`,
      ),
    /CHECK constraint failed/,
  );
  client.close();
});
