/**
 * Shared test fixtures. Not a test file itself.
 *
 * Every helper here builds its database from sql/schema.sql through migrate(), so
 * the tests exercise the real production schema rather than a hand-written subset.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fixedClock, uuidSource } from './clock.ts';
import type { Clock, IdSource } from './clock.ts';
import { migrate } from './migrate.ts';
import { SqliteClient } from './sql/sqlite-client.ts';

export const TEST_EPOCH = '2026-08-04T09:00:00.000Z';

export interface Harness {
  readonly client: SqliteClient;
  readonly clock: Clock & { advanceSeconds(seconds: number): void };
  readonly ids: IdSource;
  /** Directory holding the database file, or null for an in-memory database. */
  readonly dir: string | null;
  readonly file: string | null;
  dispose(): void;
}

function build(location: string, dir: string | null): Harness {
  const client = new SqliteClient({ location });
  migrate(client, { dialect: 'sqlite' });
  const clock = fixedClock(TEST_EPOCH);
  return {
    client,
    clock,
    ids: uuidSource,
    dir,
    file: dir === null ? null : location,
    dispose: (): void => {
      client.close();
      if (dir !== null) rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** Fast, ephemeral database. Use for everything that does not need a real file. */
export function createHarness(): Harness {
  return build(':memory:', null);
}

/** File-backed database. Needed for restart-recovery and backup/restore tests. */
export function createFileHarness(name = 'core'): Harness {
  const dir = mkdtempSync(path.join(tmpdir(), 'mk-core-'));
  return build(path.join(dir, `${name}.sqlite`), dir);
}

/** A valid minimal createTask input; override only what a test cares about. */
export function taskInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    operator: 'operator-1',
    source: 'telegram',
    intent: 'research',
    risk: 'low',
    goal: 'summarise the weekly reliability report',
    idempotency_key: 'tg:update:1',
    ...overrides,
  };
}
