import test from 'node:test';
import assert from 'node:assert/strict';
import { sha256Hex } from './canonical-json.ts';
import { SchemaDriftError } from './errors.ts';
import {
  MIGRATION_VERSION,
  appliedMigrations,
  ddlForDialect,
  migrate,
  readSchemaSource,
} from './migrate.ts';
import { extractTableNames } from './sql/dialect.ts';
import { AsyncSqliteClient } from './sql/async-sqlite-client.ts';

test('migrate applies the schema once and records the version and checksum', async () => {
  // Arrange
  const client = new AsyncSqliteClient(':memory:');

  // Act
  const result = await migrate(client, { dialect: 'sqlite' });

  // Assert
  assert.equal(result.applied, true);
  assert.equal(result.version, MIGRATION_VERSION);
  assert.equal(result.checksum, sha256Hex(readSchemaSource()));
  const recorded = await appliedMigrations(client);
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0]?.version, MIGRATION_VERSION);
  assert.equal(recorded[0]?.dialect, 'sqlite');
  await client.close();
});

test('running migrate twice is a no-op and leaves one migration row', async () => {
  // Arrange
  const client = new AsyncSqliteClient(':memory:');
  await migrate(client, { dialect: 'sqlite' });

  // Act
  const second = await migrate(client, { dialect: 'sqlite' });

  // Assert
  assert.equal(second.applied, false);
  assert.equal((await appliedMigrations(client)).length, 1);
  await client.close();
});

test('every table declared in schema.sql exists after migrate', async () => {
  // Arrange
  const client = new AsyncSqliteClient(':memory:');

  // Act
  await migrate(client, { dialect: 'sqlite' });
  const present = (
    await client.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")
  ).map((row) => row.name);

  // Assert
  for (const table of extractTableNames(readSchemaSource())) {
    assert.ok(present.includes(table), `migrate did not create "${table}"`);
  }
  assert.ok(present.includes('schema_migrations'));
  await client.close();
});

test('editing an already-applied schema is detected as drift instead of diverging silently', async () => {
  // Arrange
  const client = new AsyncSqliteClient(':memory:');
  await migrate(client, { dialect: 'sqlite' });
  const tampered = `${readSchemaSource()}\n-- an unauthorised edit\n`;

  // Act / Assert
  await assert.rejects(
    migrate(client, { dialect: 'sqlite', ddl: tampered }),
    (error: unknown) => {
      assert.ok(error instanceof SchemaDriftError);
      assert.equal(error.version, MIGRATION_VERSION);
      assert.equal(error.actualChecksum, sha256Hex(tampered));
      assert.match(error.message, /write a new migration/);
      return true;
    },
  );
  await client.close();
});

test('the postgres dialect path returns the untranslated DDL', () => {
  // Arrange
  const source = readSchemaSource();

  // Act
  const postgres = ddlForDialect(source, 'postgres');
  const sqlite = ddlForDialect(source, 'sqlite');

  // Assert
  assert.equal(postgres, source);
  assert.ok(postgres.includes('TIMESTAMPTZ'));
  assert.ok(!sqlite.includes('TIMESTAMPTZ'));
});

test('a failing migration leaves no partially created schema behind', async () => {
  // Arrange
  const client = new AsyncSqliteClient(':memory:');
  const broken = `
    CREATE TABLE IF NOT EXISTS good_one (id TEXT PRIMARY KEY);
    CREATE TABLE syntax error here (;
  `;

  // Act
  await assert.rejects(migrate(client, { dialect: 'sqlite', ddl: broken, version: '999_broken' }));

  // Assert
  const tables = (
    await client.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")
  ).map((row) => row.name);
  assert.ok(!tables.includes('good_one'), 'the first statement must have been rolled back');
  assert.equal((await appliedMigrations(client)).length, 0);
  await client.close();
});
