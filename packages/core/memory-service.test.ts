import test from 'node:test';
import assert from 'node:assert/strict';
import { addSeconds } from './clock.ts';
import { MemoryNotFoundError, NotSupportedError } from './errors.ts';
import { EMBEDDING_DIMENSIONS } from './memory-policy.ts';
import { MemoryService } from './memory-service.ts';
import { createHarness, TEST_EPOCH } from './test-support.ts';
import type { Harness } from './test-support.ts';

async function setup(): Promise<{ harness: Harness; memory: MemoryService }> {
  const harness = await createHarness();
  return {
    harness,
    memory: new MemoryService({ client: harness.client, clock: harness.clock, ids: harness.ids }),
  };
}

function fact(project: string, content: string, overrides: Record<string, unknown> = {}) {
  return {
    project,
    content,
    provenance: 'task:seed',
    confidence: 0.9,
    createdBy: 'operator-1',
    ...overrides,
  };
}

test('insert stores provenance, confidence and sensitivity and returns version 1', async () => {
  // Arrange
  const { harness, memory } = await setup();

  // Act
  const record = await memory.insert(
    fact('abi', 'the Bronx campus phone number is on the contact page', {
      sensitivity: 'confidential',
      confidence: 0.75,
    }),
  );

  // Assert
  assert.equal(record.project, 'abi');
  assert.equal(record.provenance, 'task:seed');
  assert.equal(record.confidence, 0.75);
  assert.equal(record.sensitivity, 'confidential');
  assert.equal(record.version, 1);
  assert.equal(record.corrected_at, null);
  assert.equal(record.deleted_at, null);
  await harness.dispose();
});

test('confidence outside 0..1 is refused before it reaches the database', async () => {
  // Arrange
  const { harness, memory } = await setup();

  // Act / Assert
  await assert.rejects(
    memory.insert(fact('abi', 'x', { confidence: 1.4 })), RangeError);
  await assert.rejects(
    memory.insert(fact('abi', 'x', { confidence: -0.1 })), RangeError);
  await harness.dispose();
});

test('the database enforces the confidence range even if a writer bypasses the service', async () => {
  // Arrange
  const { harness } = await setup();

  // Act / Assert
  await assert.rejects(
    harness.client.run(
        `INSERT INTO memory_records (id, project, content, provenance, confidence, sensitivity, created_by, created_at)
         VALUES ('m1', 'abi', 'c', 'p', 5, 'internal', 'op', '2026-08-04')`,
      ),
    /CHECK constraint failed/,
  );
  await harness.dispose();
});

test('a query for one project never returns another project rows', async () => {
  // Arrange
  const { harness, memory } = await setup();
  await memory.insert(fact('project-a', 'alpha secret sauce'));
  await memory.insert(fact('project-b', 'beta secret sauce'));

  // Act
  const fromA = await memory.retrieve({ project: 'project-a' });
  const fromB = await memory.retrieve({ project: 'project-b' });

  // Assert
  assert.equal(fromA.length, 1);
  assert.equal(fromA[0]?.content, 'alpha secret sauce');
  assert.equal(fromB.length, 1);
  assert.equal(fromB[0]?.content, 'beta secret sauce');
  assert.ok(fromA.every((r) => r.project === 'project-a'));
  await harness.dispose();
});

test('a substring query cannot leak across the project boundary', async () => {
  // Arrange
  const { harness, memory } = await setup();
  await memory.insert(fact('project-a', 'shared phrase appears here'));
  await memory.insert(fact('project-b', 'shared phrase appears here too'));

  // Act
  const results = await memory.retrieve({ project: 'project-a', contains: 'shared phrase' });

  // Assert
  assert.equal(results.length, 1);
  assert.equal(results[0]?.project, 'project-a');
  await harness.dispose();
});

test('soft-deleted rows are never returned by retrieval but remain readable by id', async () => {
  // Arrange
  const { harness, memory } = await setup();
  const record = await memory.insert(fact('abi', 'stale note about the old phone number'));

  // Act
  const deleted = await memory.softDelete(record.id);

  // Assert
  assert.notEqual(deleted.deleted_at, null);
  assert.equal((await memory.retrieve({ project: 'abi' })).length, 0);
  assert.equal((await memory.getById(record.id))?.content, 'stale note about the old phone number');
  await harness.dispose();
});

test('rows at or past retention_until are never returned', async () => {
  // Arrange
  const { harness, memory } = await setup();
  await memory.insert(
    fact('abi', 'short-lived note', { retentionUntil: addSeconds(TEST_EPOCH, 60) }),
  );
  await memory.insert(fact('abi', 'permanent note'));
  assert.equal((await memory.retrieve({ project: 'abi' })).length, 2);

  // Act
  harness.clock.advanceSeconds(61);
  const remaining = await memory.retrieve({ project: 'abi' });

  // Assert
  assert.equal(remaining.length, 1);
  assert.equal(remaining[0]?.content, 'permanent note');
  await harness.dispose();
});

test('a correction creates a new version and marks the old one corrected without destroying it', async () => {
  // Arrange
  const { harness, memory } = await setup();
  const original = await memory.insert(fact('abi', 'the campus opens at 08:00'));

  // Act
  const { previous, current } = await memory.correct(original.id, {
    content: 'the campus opens at 09:00',
    provenance: 'operator correction 2026-08-04',
    confidence: 1,
    correctedBy: 'operator-1',
  });

  // Assert
  assert.equal(current.version, 2);
  assert.equal(current.supersedes, original.id);
  assert.equal(previous.superseded_by, current.id);
  assert.notEqual(previous.corrected_at, null);
  assert.equal(previous.content, 'the campus opens at 08:00', 'history must be intact');
  const live = await memory.retrieve({ project: 'abi' });
  assert.equal(live.length, 1);
  assert.equal(live[0]?.content, 'the campus opens at 09:00');
  await harness.dispose();
});

test('history returns the full version chain oldest first', async () => {
  // Arrange
  const { harness, memory } = await setup();
  const v1 = await memory.insert(fact('abi', 'v1'));
  const v2 = (await memory.correct(v1.id, {
    content: 'v2',
    provenance: 'p2',
    confidence: 0.8,
    correctedBy: 'operator-1',
  })).current;
  const v3 = (await memory.correct(v2.id, {
    content: 'v3',
    provenance: 'p3',
    confidence: 0.95,
    correctedBy: 'operator-1',
  })).current;

  // Act
  const chain = await memory.history(v3.id);

  // Assert
  assert.deepEqual(chain.map((r) => r.content), ['v1', 'v2', 'v3']);
  assert.deepEqual(chain.map((r) => r.version), [1, 2, 3]);
  await harness.dispose();
});

test('correcting an already-corrected version is refused', async () => {
  // Arrange
  const { harness, memory } = await setup();
  const v1 = await memory.insert(fact('abi', 'v1'));
  await memory.correct(v1.id, { content: 'v2', provenance: 'p', confidence: 0.9, correctedBy: 'op' });

  // Act / Assert
  await assert.rejects(
    memory.correct(v1.id, { content: 'v2b', provenance: 'p', confidence: 0.9, correctedBy: 'op' }),
    /already corrected/,
  );
  await harness.dispose();
});

test('a failed correction leaves no orphan version behind', async () => {
  // Arrange
  const { harness, memory } = await setup();
  const v1 = await memory.insert(fact('abi', 'v1'));
  await memory.correct(v1.id, { content: 'v2', provenance: 'p', confidence: 0.9, correctedBy: 'op' });
  const before = await harness.client.get<{ n: number }>('SELECT COUNT(*) AS n FROM memory_records');

  // Act
  await assert.rejects(
    memory.correct(v1.id, { content: 'v2b', provenance: 'p', confidence: 0.9, correctedBy: 'op' }),
  );

  // Assert
  const after = await harness.client.get<{ n: number }>('SELECT COUNT(*) AS n FROM memory_records');
  assert.equal(Number(after?.n), Number(before?.n));
  await harness.dispose();
});

test('maxSensitivity excludes rows above the requested level', async () => {
  // Arrange
  const { harness, memory } = await setup();
  await memory.insert(fact('abi', 'public brochure text', { sensitivity: 'public' }));
  await memory.insert(fact('abi', 'internal process note', { sensitivity: 'internal' }));
  await memory.insert(fact('abi', 'a credential rotation note', { sensitivity: 'secret' }));

  // Act
  const results = await memory.retrieve({ project: 'abi', maxSensitivity: 'internal' });

  // Assert
  assert.deepEqual(
    results.map((r) => r.sensitivity).sort(),
    ['internal', 'public'],
  );
  await harness.dispose();
});

test('minConfidence filters out low-confidence rows', async () => {
  // Arrange
  const { harness, memory } = await setup();
  await memory.insert(fact('abi', 'a guess', { confidence: 0.3 }));
  await memory.insert(fact('abi', 'a verified fact', { confidence: 0.99 }));

  // Act
  const results = await memory.retrieve({ project: 'abi', minConfidence: 0.8 });

  // Assert
  assert.equal(results.length, 1);
  assert.equal(results[0]?.content, 'a verified fact');
  await harness.dispose();
});

test('a row is insertable with no embedding, and stores NULL for it', async () => {
  // Arrange
  const { harness, memory } = await setup();

  // Act
  const record = await memory.insert(fact('abi', 'a fact with no vector attached'));
  const raw = await harness.client.get<{ embedding: unknown }>(
    'SELECT embedding FROM memory_records WHERE id = ?',
    [record.id],
  );

  // Assert
  assert.equal(raw?.embedding, null, 'no embedding provider exists, so this must be NULL');
  await harness.dispose();
});

test('countMissingEmbeddings reports every live row because no embedding has been generated', async () => {
  // Arrange
  const { harness, memory } = await setup();
  await memory.insert(fact('abi', 'one'));
  await memory.insert(fact('abi', 'two'));
  await memory.insert(fact('other-project', 'three'));

  // Act / Assert
  assert.equal(await memory.countMissingEmbeddings('abi'), 2);
  assert.equal(await memory.countMissingEmbeddings('other-project'), 1);
  assert.equal(await memory.countMissingEmbeddings('no-such-project'), 0);
  await harness.dispose();
});

test('searchSimilar is refused as unimplemented and does NOT fall back to substring matching', async () => {
  // Arrange: a row that a substring search would happily return, so a silent
  // keyword fallback would be visible as a passing "semantic" result.
  const { harness, memory } = await setup();
  await memory.insert(fact('abi', 'the campus opens at 09:00'));
  const queryVector = new Array<number>(EMBEDDING_DIMENSIONS).fill(0.01);

  // Act / Assert
  assert.throws(
    () => memory.searchSimilar({ project: 'abi', embedding: queryVector }),
    (error: unknown) => {
      assert.ok(error instanceof NotSupportedError);
      assert.equal(error.code, 'not_supported');
      assert.match(error.message, /not implemented/);
      assert.match(error.message, /Refusing to fall back to substring matching/);
      assert.match(error.message, /Use retrieve\(\) instead/);
      return true;
    },
  );
  // The text-based path is untouched and still works.
  assert.equal((await memory.retrieve({ project: 'abi', contains: 'campus' })).length, 1);
  await harness.dispose();
});

test('requireById throws MemoryNotFoundError for an unknown id', async () => {
  // Arrange
  const { harness, memory } = await setup();

  // Act / Assert
  await assert.rejects(
    memory.requireById('00000000-0000-4000-8000-000000000000'), MemoryNotFoundError);
  await harness.dispose();
});
