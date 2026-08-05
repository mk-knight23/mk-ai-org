import test from 'node:test';
import assert from 'node:assert/strict';
import { BindTypeError } from '../errors.ts';
import { SqliteClient, toBindValue } from './sqlite-client.ts';

function scratch(): SqliteClient {
  const client = new SqliteClient(':memory:');
  client.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, label TEXT, flag INTEGER, amount REAL)');
  return client;
}

test('run reports the number of rows it actually changed', () => {
  // Arrange
  const client = scratch();

  // Act
  const inserted = client.run('INSERT INTO t (label) VALUES (?)', ['a']);
  const missed = client.run('UPDATE t SET label = ? WHERE label = ?', ['b', 'nonexistent']);

  // Assert
  assert.equal(inserted.changes, 1);
  assert.equal(missed.changes, 0);
  client.close();
});

test('get returns undefined rather than throwing when no row matches', () => {
  // Arrange
  const client = scratch();

  // Act
  const row = client.get('SELECT * FROM t WHERE id = ?', [999]);

  // Assert
  assert.equal(row, undefined);
  client.close();
});

test('booleans, Dates, null and undefined are normalised before binding', () => {
  // Arrange / Act / Assert
  assert.equal(toBindValue(true), 1);
  assert.equal(toBindValue(false), 0);
  assert.equal(toBindValue(undefined), null);
  assert.equal(toBindValue(null), null);
  assert.equal(toBindValue(new Date('2026-08-04T09:00:00.000Z')), '2026-08-04T09:00:00.000Z');
  assert.equal(toBindValue('x'), 'x');
  assert.equal(toBindValue(1.5), 1.5);
});

test('binding a plain object is refused instead of being silently JSON-encoded', () => {
  // Act / Assert
  assert.throws(() => toBindValue({ a: 1 }), BindTypeError);
});

test('a boolean parameter round-trips through the database as 1', () => {
  // Arrange
  const client = scratch();

  // Act
  client.run('INSERT INTO t (label, flag) VALUES (?, ?)', ['a', true]);
  const row = client.get<{ flag: number }>('SELECT flag FROM t WHERE label = ?', ['a']);

  // Assert
  assert.equal(row?.flag, 1);
  client.close();
});

test('transaction commits every write when fn returns', () => {
  // Arrange
  const client = scratch();

  // Act
  const returned = client.transaction(() => {
    client.run('INSERT INTO t (label) VALUES (?)', ['x']);
    client.run('INSERT INTO t (label) VALUES (?)', ['y']);
    return 'done';
  });

  // Assert
  assert.equal(returned, 'done');
  assert.equal(client.all('SELECT id FROM t').length, 2);
  assert.equal(client.transactionDepth, 0);
  client.close();
});

test('transaction rolls back every write when fn throws', () => {
  // Arrange
  const client = scratch();
  client.run('INSERT INTO t (label) VALUES (?)', ['pre-existing']);

  // Act
  assert.throws( // sync-ok: SqliteClient is the synchronous client; its run/transaction return values, not promises
    () =>
      client.transaction(() => {
        client.run('INSERT INTO t (label) VALUES (?)', ['doomed-1']);
        client.run('INSERT INTO t (label) VALUES (?)', ['doomed-2']);
        throw new Error('deliberate failure');
      }),
    /deliberate failure/,
  );

  // Assert
  const labels = client.all<{ label: string }>('SELECT label FROM t').map((r) => r.label);
  assert.deepEqual(labels, ['pre-existing']);
  assert.equal(client.transactionDepth, 0);
  client.close();
});

test('a nested transaction rolls back to its savepoint without losing the outer work', () => {
  // Arrange
  const client = scratch();

  // Act
  client.transaction(() => {
    client.run('INSERT INTO t (label) VALUES (?)', ['outer']);
    assert.throws( // sync-ok: SqliteClient is the synchronous client; its run/transaction return values, not promises
      () =>
        client.transaction(() => {
          client.run('INSERT INTO t (label) VALUES (?)', ['inner']);
          throw new Error('inner failure');
        }),
      /inner failure/,
    );
  });

  // Assert
  const labels = client.all<{ label: string }>('SELECT label FROM t').map((r) => r.label);
  assert.deepEqual(labels, ['outer']);
  assert.equal(client.transactionDepth, 0);
  client.close();
});

test('close is idempotent so a crash-and-cleanup path cannot fail on a second close', () => {
  // Arrange
  const client = scratch();

  // Act
  client.close();
  client.close();

  // Assert
  assert.equal(client.isOpen, false);
});

test('foreign keys are enforced by default', () => {
  // Arrange
  const client = new SqliteClient(':memory:');
  client.exec('CREATE TABLE parent (id TEXT PRIMARY KEY)');
  client.exec('CREATE TABLE child (id TEXT PRIMARY KEY, parent_id TEXT REFERENCES parent (id))');

  // Act / Assert
  assert.throws( // sync-ok: SqliteClient is the synchronous client; its run/transaction return values, not promises
    () => client.run('INSERT INTO child (id, parent_id) VALUES (?, ?)', ['c1', 'missing']),
    /FOREIGN KEY constraint failed/,
  );
  client.close();
});
