/**
 * The async adapter, and specifically the interleaving hazards the async signature
 * introduces that the synchronous one could not have.
 *
 * The sync client got atomicity for free: `fn` could not yield, so nothing could run
 * between BEGIN and COMMIT. Under promises that is no longer true, and these tests
 * exist to prove the lock in AsyncSqliteClient actually closes the window rather than
 * the suite passing because nothing in it happens to run concurrently.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { AsyncSqliteClient } from './async-sqlite-client.ts';

async function scratch(): Promise<AsyncSqliteClient> {
  const client = new AsyncSqliteClient(':memory:');
  await client.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, label TEXT)');
  return client;
}

/** A real macrotask yield: strictly stronger than awaiting a resolved promise. */
function tick(): Promise<void> {
  return new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
}

async function labels(client: AsyncSqliteClient): Promise<string[]> {
  const rows = await client.all<{ label: string }>('SELECT label FROM t ORDER BY id');
  return rows.map((row) => row.label);
}

test('every method resolves a promise over the synchronous driver', async () => {
  // Arrange
  const client = await scratch();

  // Act
  const inserted = await client.run('INSERT INTO t (label) VALUES (?)', ['a']);
  const row = await client.get<{ label: string }>('SELECT label FROM t WHERE id = ?', [1]);
  const missing = await client.get('SELECT label FROM t WHERE id = ?', [999]);

  // Assert
  assert.equal(inserted.changes, 1);
  assert.equal(row?.label, 'a');
  assert.equal(missing, undefined);
  await client.close();
});

test('transaction commits every write when fn resolves', async () => {
  // Arrange
  const client = await scratch();

  // Act
  const returned = await client.transaction(async () => {
    await client.run('INSERT INTO t (label) VALUES (?)', ['x']);
    await client.run('INSERT INTO t (label) VALUES (?)', ['y']);
    return 'done';
  });

  // Assert
  assert.equal(returned, 'done');
  assert.deepEqual(await labels(client), ['x', 'y']);
  assert.equal(client.transactionDepth, 0);
  assert.equal(client.isTransactionOpen, false);
  await client.close();
});

test('transaction rolls back every write when fn rejects', async () => {
  // Arrange
  const client = await scratch();
  await client.run('INSERT INTO t (label) VALUES (?)', ['pre-existing']);

  // Act
  await assert.rejects(
    client.transaction(async () => {
      await client.run('INSERT INTO t (label) VALUES (?)', ['doomed-1']);
      await client.run('INSERT INTO t (label) VALUES (?)', ['doomed-2']);
      throw new Error('deliberate failure');
    }),
    /deliberate failure/,
  );

  // Assert
  assert.deepEqual(await labels(client), ['pre-existing']);
  assert.equal(client.transactionDepth, 0);
  await client.close();
});

test('a rejected promise, not just a synchronous throw, rolls the transaction back', async () => {
  // Arrange: the async signature adds a failure mode the sync client did not have —
  // a callback that returns a rejecting promise rather than throwing inline.
  const client = await scratch();

  // Act
  await assert.rejects(
    client.transaction(async () => {
      await client.run('INSERT INTO t (label) VALUES (?)', ['doomed']);
      await tick();
      return Promise.reject(new Error('rejected after yielding'));
    }),
    /rejected after yielding/,
  );

  // Assert
  assert.deepEqual(await labels(client), []);
  assert.equal(client.transactionDepth, 0);
  await client.close();
});

test('a nested transaction rolls back to its savepoint without losing the outer work', async () => {
  // Arrange
  const client = await scratch();

  // Act
  await client.transaction(async () => {
    await client.run('INSERT INTO t (label) VALUES (?)', ['outer']);
    await assert.rejects(
      client.transaction(async () => {
        await client.run('INSERT INTO t (label) VALUES (?)', ['inner']);
        throw new Error('inner failure');
      }),
      /inner failure/,
    );
  });

  // Assert
  assert.deepEqual(await labels(client), ['outer']);
  assert.equal(client.transactionDepth, 0);
  await client.close();
});

test('a write issued from outside an open transaction is not swept into its rollback', async () => {
  // Arrange: THE hazard the async port introduces. The transaction yields the event
  // loop while it is open, and SQLite transactions belong to the CONNECTION, so an
  // unrelated write reaching the same handle would be rolled back with it.
  const client = await scratch();

  // Act
  const txn = client.transaction(async () => {
    await client.run('INSERT INTO t (label) VALUES (?)', ['inside']);
    await tick();
    await tick();
    throw new Error('transaction fails after yielding');
  });
  const outside = client.run('INSERT INTO t (label) VALUES (?)', ['outside']);

  await assert.rejects(txn, /transaction fails after yielding/);
  await outside;

  // Assert: the transaction's own write is gone; the outsider's write survived.
  assert.deepEqual(await labels(client), ['outside']);
  await client.close();
});

test('an outside operation genuinely queues behind an open transaction', async () => {
  // Arrange: proves the previous test passes because of the lock, not by luck.
  const client = await scratch();
  const order: string[] = [];

  // Act
  const txn = client.transaction(async () => {
    await client.run('INSERT INTO t (label) VALUES (?)', ['tx']);
    await tick();
    // While we are open and yielded, the outsider must be parked, not executing.
    assert.equal(client.isTransactionOpen, true);
    assert.ok(client.queuedOperations >= 1, 'the outside write must be waiting on the lock');
    order.push('transaction-body');
    return 'committed';
  });
  const outside = client
    .run('INSERT INTO t (label) VALUES (?)', ['after'])
    .then(() => order.push('outside-write'));

  // Assert
  assert.equal(await txn, 'committed');
  await outside;
  assert.deepEqual(order, ['transaction-body', 'outside-write']);
  assert.deepEqual(await labels(client), ['tx', 'after']);
  await client.close();
});

test('two concurrent transactions serialise: one failing does not undo the other', async () => {
  // Arrange: without the lock the second transaction would see depth > 0, believe
  // itself nested, and issue a SAVEPOINT inside a transaction it does not own.
  const client = await scratch();

  // Act
  const first = client.transaction(async () => {
    await client.run('INSERT INTO t (label) VALUES (?)', ['a1']);
    await tick();
    await client.run('INSERT INTO t (label) VALUES (?)', ['a2']);
    return 'first';
  });
  const second = client.transaction(async () => {
    await client.run('INSERT INTO t (label) VALUES (?)', ['b1']);
    await tick();
    throw new Error('second fails');
  });

  // Assert
  assert.equal(await first, 'first');
  await assert.rejects(second, /second fails/);
  assert.deepEqual(await labels(client), ['a1', 'a2']);
  assert.equal(client.transactionDepth, 0);
  await client.close();
});

test('concurrent transactions never observe a nesting depth they did not create', async () => {
  // Arrange: a sibling transaction that believed itself nested would see depth 1 on
  // entry. Each outermost transaction must enter at depth 0.
  const client = await scratch();
  const depthsOnEntry: number[] = [];

  const body = async (label: string): Promise<void> => {
    depthsOnEntry.push(client.transactionDepth);
    await client.run('INSERT INTO t (label) VALUES (?)', [label]);
    await tick();
  };

  // Act
  await Promise.all([
    client.transaction(async () => {
      await body('one');
    }),
    client.transaction(async () => {
      await body('two');
    }),
    client.transaction(async () => {
      await body('three');
    }),
  ]);

  // Assert
  assert.deepEqual(depthsOnEntry, [1, 1, 1], 'each body runs at exactly one open level');
  assert.deepEqual((await labels(client)).sort(), ['one', 'three', 'two']);
  assert.equal(client.transactionDepth, 0);
  await client.close();
});

test('a helper awaited inside a transaction reaches the database without deadlocking', async () => {
  // Arrange: operations issued from inside the callback must bypass the lock the
  // transaction itself holds. AsyncLocalStorage carries the frame across awaits.
  const client = await scratch();
  const helper = async (label: string): Promise<number> => {
    const result = await client.run('INSERT INTO t (label) VALUES (?)', [label]);
    const row = await client.get<{ n: number }>('SELECT COUNT(*) AS n FROM t');
    return Number(row?.n ?? 0) + result.changes - 1;
  };

  // Act
  const count = await client.transaction(async () => helper('via-helper'));

  // Assert
  assert.equal(count, 1);
  assert.deepEqual(await labels(client), ['via-helper']);
  await client.close();
});

test('a continuation that outlives its transaction is not treated as being inside it', async () => {
  // Arrange: the frame is compared by identity, so a leaked async context from a
  // finished transaction must NOT inherit the right to bypass the lock.
  const client = await scratch();
  let escaped: (() => Promise<{ changes: number }>) | null = null;

  // Act
  await client.transaction(async () => {
    await client.run('INSERT INTO t (label) VALUES (?)', ['committed']);
    escaped = (): Promise<{ changes: number }> =>
      client.run('INSERT INTO t (label) VALUES (?)', ['after-the-fact']);
  });

  assert.ok(escaped !== null);
  // Runs in the transaction's async context, but that transaction is over.
  await (escaped as () => Promise<{ changes: number }>)();

  // Assert: it committed on its own rather than joining a transaction that had ended.
  assert.deepEqual(await labels(client), ['committed', 'after-the-fact']);
  assert.equal(client.isTransactionOpen, false);
  await client.close();
});

test('close is idempotent so a crash-and-cleanup path cannot fail on a second close', async () => {
  // Arrange
  const client = await scratch();

  // Act
  await client.close();
  await client.close();

  // Assert
  assert.equal(client.isOpen, false);
});

test('the underlying synchronous client is reachable for the one seam that cannot await', async () => {
  // Arrange: ApprovalLookup.findByTokenHash in packages/telegram is declared
  // synchronous, so the in-process lookup needs this escape hatch. Documented as
  // SQLite-only: PgClient has no equivalent, which is the residue of B-10.
  const client = await scratch();
  await client.run('INSERT INTO t (label) VALUES (?)', ['sync-visible']);

  // Act
  const row = client.sync.get<{ label: string }>('SELECT label FROM t WHERE id = ?', [1]);

  // Assert
  assert.equal(row?.label, 'sync-visible');
  assert.equal(client.location, ':memory:');
  await client.close();
});
