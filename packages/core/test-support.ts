/**
 * Shared test fixtures. Not a test file itself.
 *
 * Every helper here builds its database from sql/schema.sql through migrate(), so
 * the tests exercise the real production schema rather than a hand-written subset.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ApprovalService } from './approval-service.ts';
import type { RequestApprovalResult } from './approval-service.ts';
import { fixedClock, uuidSource } from './clock.ts';
import type { Clock, IdSource } from './clock.ts';
import { migrate } from './migrate.ts';
import { AsyncSqliteClient } from './sql/async-sqlite-client.ts';
import { TaskService } from './task-service.ts';

export const TEST_EPOCH = '2026-08-04T09:00:00.000Z';

export interface Harness {
  readonly client: AsyncSqliteClient;
  readonly clock: Clock & { advanceSeconds(seconds: number): void };
  readonly ids: IdSource;
  /** Directory holding the database file, or null for an in-memory database. */
  readonly dir: string | null;
  readonly file: string | null;
  dispose(): Promise<void>;
}

async function build(location: string, dir: string | null): Promise<Harness> {
  const client = new AsyncSqliteClient({ location });
  await migrate(client, { dialect: 'sqlite' });
  const clock = fixedClock(TEST_EPOCH);
  return {
    client,
    clock,
    ids: uuidSource,
    dir,
    file: dir === null ? null : location,
    dispose: async (): Promise<void> => {
      await client.close();
      if (dir !== null) rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** Fast, ephemeral database. Use for everything that does not need a real file. */
export function createHarness(): Promise<Harness> {
  return build(':memory:', null);
}

/** File-backed database. Needed for restart-recovery and backup/restore tests. */
export function createFileHarness(name = 'core'): Promise<Harness> {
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

// --- Approval fixtures, shared by approval-service.test.ts and approval-token.test.ts ---

export const FIXTURE_REQUESTER = 'telegram:1001';
export const FIXTURE_APPROVER = 'telegram:2002';

export const FIXTURE_APPROVAL_PAYLOAD = Object.freeze({
  to: 'newlead@example.test',
  subject: 'Following up',
  body: 'Hello there',
});

export interface ApprovalFixture {
  readonly harness: Harness;
  readonly approvals: ApprovalService;
  readonly taskId: string;
}

/** A harness with one high-risk email task and an ApprovalService wired to it. */
export async function createApprovalFixture(
  authorizedDeciders?: readonly string[],
): Promise<ApprovalFixture> {
  const harness = await createHarness();
  const tasks = new TaskService({ client: harness.client, clock: harness.clock, ids: harness.ids });
  const task = await tasks.createTask(
    taskInput({ intent: 'email', risk: 'high', operator: FIXTURE_REQUESTER }) as never,
  );
  const approvals = new ApprovalService({
    client: harness.client,
    clock: harness.clock,
    ids: harness.ids,
    authorizedDeciders,
  });
  return { harness, approvals, taskId: task.id };
}

/** Requests a standard email approval against the fixture task. */
export function requestFixtureApproval(
  fixture: ApprovalFixture,
  payload: unknown = FIXTURE_APPROVAL_PAYLOAD,
  requestedBy: string = FIXTURE_REQUESTER,
): Promise<RequestApprovalResult> {
  return fixture.approvals.requestApproval({
    taskId: fixture.taskId,
    action: 'email_new_recipient',
    description: 'send a first-contact email to newlead@example.test',
    payload,
    requestedBy,
  });
}
