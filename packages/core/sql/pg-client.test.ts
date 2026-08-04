/**
 * The only part of the PostgreSQL adapter that can honestly be tested without a
 * PostgreSQL server: the pure placeholder rewriter, plus a structural check that
 * the adapter exposes the full SqlClient method surface.
 *
 * NOTHING here opens a connection. PgClient's query behaviour, transaction
 * handling and `pg` interop remain UNVERIFIED in this build.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PgClient,
  SQL_CLIENT_METHODS,
  countPlaceholders,
  rewritePlaceholders,
} from './pg-client.ts';

test('positional placeholders are numbered from one in order', () => {
  // Act
  const out = rewritePlaceholders('INSERT INTO t (a, b, c) VALUES (?, ?, ?)');

  // Assert
  assert.equal(out, 'INSERT INTO t (a, b, c) VALUES ($1, $2, $3)');
});

test('a query with no placeholders is returned unchanged', () => {
  // Arrange
  const sql = 'SELECT count(*) FROM tasks';

  // Act / Assert
  assert.equal(rewritePlaceholders(sql), sql);
  assert.equal(countPlaceholders(sql), 0);
});

test('question marks inside string literals are not treated as placeholders', () => {
  // Act
  const out = rewritePlaceholders("SELECT * FROM t WHERE label = 'why?' AND id = ?");

  // Assert
  assert.equal(out, "SELECT * FROM t WHERE label = 'why?' AND id = $1");
  assert.equal(countPlaceholders(out), 1);
});

test('escaped quotes inside a literal do not end the literal early', () => {
  // Act
  const out = rewritePlaceholders("SELECT * FROM t WHERE a = 'it''s ? fine' AND b = ?");

  // Assert
  assert.equal(out, "SELECT * FROM t WHERE a = 'it''s ? fine' AND b = $1");
});

test('question marks inside quoted identifiers are preserved', () => {
  // Act
  const out = rewritePlaceholders('SELECT "odd?column" FROM t WHERE id = ?');

  // Assert
  assert.equal(out, 'SELECT "odd?column" FROM t WHERE id = $1');
});

test('question marks inside line and block comments are preserved', () => {
  // Act
  const line = rewritePlaceholders('SELECT 1 -- really? \nWHERE id = ?');
  const block = rewritePlaceholders('SELECT 1 /* really? */ WHERE id = ?');

  // Assert
  assert.equal(line, 'SELECT 1 -- really? \nWHERE id = $1');
  assert.equal(block, 'SELECT 1 /* really? */ WHERE id = $1');
});

test('question marks inside a dollar-quoted body are preserved', () => {
  // Act
  const out = rewritePlaceholders("DO $tag$ BEGIN RAISE NOTICE 'huh?'; END $tag$; SELECT ?");

  // Assert
  assert.equal(out, "DO $tag$ BEGIN RAISE NOTICE 'huh?'; END $tag$; SELECT $1");
});

test('existing dollar parameters are left alone and not renumbered', () => {
  // Arrange
  const sql = 'SELECT * FROM t WHERE a = $1 AND b = ?';

  // Act
  const out = rewritePlaceholders(sql);

  // Assert: the pre-existing $1 stays, the ? becomes $1 as well -- proving why
  // callers must use one placeholder style per statement.
  assert.equal(out, 'SELECT * FROM t WHERE a = $1 AND b = $1');
});

test('multi-line insert with many placeholders numbers all of them', () => {
  // Arrange
  const sql = `INSERT INTO tasks (id, operator, state)
               VALUES (?, ?, ?)
               ON CONFLICT (idempotency_key) DO NOTHING`;

  // Act
  const out = rewritePlaceholders(sql);

  // Assert
  assert.ok(out.includes('VALUES ($1, $2, $3)'));
  assert.equal(countPlaceholders(sql), 3);
});

test('PgClient exposes the entire SqlClient method surface', () => {
  // Arrange: a stub pool, never actually queried.
  const pool = {
    connect: async (): Promise<never> => {
      throw new Error('not called');
    },
    query: async (): Promise<never> => {
      throw new Error('not called');
    },
    end: async (): Promise<void> => undefined,
  };

  // Act
  const client = new PgClient(pool as never);

  // Assert
  for (const method of SQL_CLIENT_METHODS) {
    assert.equal(
      typeof (client as unknown as Record<string, unknown>)[method],
      'function',
      `PgClient is missing ${method}()`,
    );
  }
});
