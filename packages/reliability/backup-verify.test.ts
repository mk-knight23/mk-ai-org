import test from 'node:test';
import assert from 'node:assert/strict';

import { EVENT_TYPES } from '../contracts/events.ts';
import type { AsyncSqlClient } from '../contracts/sql.ts';
import { createAsyncSqliteClient } from './async-sqlite-client.ts';
import {
  BACKUP_MAX_AGE_HOURS,
  initBackupStore,
  latestBackup,
  MIN_PLAUSIBLE_BYTES,
  MIN_SIZE_RATIO,
  recordBackup,
  recordRestoreDrill,
  RESTORE_DRILL_MAX_AGE_DAYS,
  verifyBackupPosture,
} from './backup-verify.ts';
import type { BackupManifest, RestoreDrill } from './backup-verify.ts';
import { manualClock, sequentialIds } from './fakes.ts';

const NOW = 1_700_000_000_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;
const SHA = 'a'.repeat(64);

async function fixture(): Promise<{
  readonly sql: AsyncSqlClient;
  readonly clock: ReturnType<typeof manualClock>;
  readonly deps: { clock: () => number; newId: () => string };
}> {
  const sql = createAsyncSqliteClient(':memory:');
  await initBackupStore(sql);
  const clock = manualClock(NOW);
  return { sql, clock, deps: { clock: clock.now, newId: sequentialIds('evt') } };
}

function manifest(over: Partial<BackupManifest> = {}): BackupManifest {
  return Object.freeze({
    id: 'backup-1',
    target: 'postgres',
    size_bytes: 50_000_000,
    sha256: SHA,
    taken_at_ms: NOW - HOUR,
    location: 's3://mk-backups/postgres/backup-1.dump',
    ...over,
  });
}

function drill(over: Partial<RestoreDrill> = {}): RestoreDrill {
  return Object.freeze({
    id: 'drill-1',
    manifest_id: 'backup-1',
    target: 'postgres',
    succeeded: 1,
    rows_verified: 12_345,
    detail: 'restored into a scratch database and row counts matched',
    tested_at_ms: NOW - DAY,
    ...over,
  });
}

test('no manifest at all is reported as missing', async (t) => {
  const f = await fixture();
  t.after(() => f.sql.close());
  const v = await verifyBackupPosture(f.sql, 'postgres', f.deps);
  assert.equal(v.verdict, 'missing');
  assert.match(v.reason, /no backup manifest recorded for "postgres"/);
  assert.equal(v.backup_age_hours, null);
});

test('a fresh backup with a recent successful drill is ok', async (t) => {
  const f = await fixture();
  t.after(() => f.sql.close());
  await recordBackup(f.sql, manifest(), f.deps);
  await recordRestoreDrill(f.sql, drill(), f.deps);

  const v = await verifyBackupPosture(f.sql, 'postgres', f.deps);
  assert.equal(v.verdict, 'ok');
  assert.equal(v.backup_age_hours, 1);
  assert.equal(v.drill_age_days, 1);
});

test('an untested backup is NOT treated as a working backup', async (t) => {
  const f = await fixture();
  t.after(() => f.sql.close());
  await recordBackup(f.sql, manifest(), f.deps);

  const v = await verifyBackupPosture(f.sql, 'postgres', f.deps);
  assert.equal(v.verdict, 'untested');
  assert.match(v.reason, /an untested backup is not a backup/);
  assert.equal(v.drill_age_days, null);
});

test('a failed restore drill does not count as tested', async (t) => {
  const f = await fixture();
  t.after(() => f.sql.close());
  await recordBackup(f.sql, manifest(), f.deps);
  await recordRestoreDrill(f.sql, drill({ succeeded: 0, detail: 'restore aborted: schema mismatch' }), f.deps);

  assert.equal((await verifyBackupPosture(f.sql, 'postgres', f.deps)).verdict, 'untested');
});

test('an overdue restore drill is reported as untested', async (t) => {
  const f = await fixture();
  t.after(() => f.sql.close());
  await recordBackup(f.sql, manifest(), f.deps);
  await recordRestoreDrill(
    f.sql,
    drill({ tested_at_ms: NOW - (RESTORE_DRILL_MAX_AGE_DAYS + 1) * DAY }),
    f.deps,
  );

  const v = await verifyBackupPosture(f.sql, 'postgres', f.deps);
  assert.equal(v.verdict, 'untested');
  assert.match(v.reason, /last successful restore drill was 8.0 days ago \(limit 7\)/);
});

test('a backup older than the freshness limit is stale', async (t) => {
  const f = await fixture();
  t.after(() => f.sql.close());
  await recordBackup(f.sql, manifest({ taken_at_ms: NOW - (BACKUP_MAX_AGE_HOURS + 2) * HOUR }), f.deps);
  await recordRestoreDrill(f.sql, drill(), f.deps);

  const v = await verifyBackupPosture(f.sql, 'postgres', f.deps);
  assert.equal(v.verdict, 'stale');
  assert.match(v.reason, /is 26.0h old \(limit 24h\)/);
});

test('an implausibly small dump is suspect', async (t) => {
  const f = await fixture();
  t.after(() => f.sql.close());
  await recordBackup(f.sql, manifest({ size_bytes: MIN_PLAUSIBLE_BYTES - 1 }), f.deps);

  const v = await verifyBackupPosture(f.sql, 'postgres', f.deps);
  assert.equal(v.verdict, 'suspect');
  assert.match(v.reason, /is only 1023 bytes/);
});

test('a malformed checksum is suspect', async (t) => {
  const f = await fixture();
  t.after(() => f.sql.close());
  await recordBackup(f.sql, manifest({ sha256: 'not-a-real-digest' }), f.deps);

  const v = await verifyBackupPosture(f.sql, 'postgres', f.deps);
  assert.equal(v.verdict, 'suspect');
  assert.match(v.reason, /malformed sha256 checksum/);
});

test('a silently truncated backup is caught by the size-ratio floor', async (t) => {
  const f = await fixture();
  t.after(() => f.sql.close());
  await recordBackup(f.sql, manifest({ id: 'backup-old', taken_at_ms: NOW - 2 * HOUR, size_bytes: 100_000_000 }), f.deps);
  await recordBackup(
    f.sql,
    manifest({ id: 'backup-new', taken_at_ms: NOW - HOUR, size_bytes: 100_000_000 * (MIN_SIZE_RATIO - 0.1) }),
    f.deps,
  );

  const v = await verifyBackupPosture(f.sql, 'postgres', f.deps);
  assert.equal(v.verdict, 'suspect');
  assert.match(v.reason, /shrank to 40% of the previous one/);
  assert.match(v.reason, /possible truncation/);
});

test('a modest size decrease is accepted', async (t) => {
  const f = await fixture();
  t.after(() => f.sql.close());
  await recordBackup(f.sql, manifest({ id: 'b1', taken_at_ms: NOW - 2 * HOUR, size_bytes: 100 * 1024 }), f.deps);
  await recordBackup(f.sql, manifest({ id: 'b2', taken_at_ms: NOW - HOUR, size_bytes: 90 * 1024 }), f.deps);
  await recordRestoreDrill(f.sql, drill({ manifest_id: 'b2' }), f.deps);

  assert.equal((await verifyBackupPosture(f.sql, 'postgres', f.deps)).verdict, 'ok');
  assert.equal((await latestBackup(f.sql, 'postgres'))?.id, 'b2');
});

test('backup.completed and restore.tested events match the frozen contract', async (t) => {
  const f = await fixture();
  t.after(() => f.sql.close());

  const b = await recordBackup(f.sql, manifest(), f.deps);
  assert.ok(EVENT_TYPES.includes(b.type));
  assert.equal(b.type, 'backup.completed');
  assert.equal(b.idempotency_key, 'backup.completed:backup-1');
  assert.equal(b.actor, 'reliability.backup-verify');
  assert.equal(b.task_id, null);
  assert.equal(b.occurred_at, new Date(NOW).toISOString());
  assert.equal(b.payload.size_bytes, 50_000_000);

  const r = await recordRestoreDrill(f.sql, drill(), f.deps);
  assert.ok(EVENT_TYPES.includes(r.type));
  assert.equal(r.type, 'restore.tested');
  assert.equal(r.idempotency_key, 'restore.tested:drill-1');
  assert.equal(r.payload.rows_verified, 12_345);
});

test('re-recording the same manifest id upserts instead of duplicating', async (t) => {
  const f = await fixture();
  t.after(() => f.sql.close());
  await recordBackup(f.sql, manifest({ size_bytes: 10 }), f.deps);
  await recordBackup(f.sql, manifest({ size_bytes: 20_000_000 }), f.deps);
  const rows = await f.sql.all('SELECT id FROM backup_manifests');
  assert.equal(rows.length, 1);
  assert.equal((await latestBackup(f.sql, 'postgres'))?.size_bytes, 20_000_000);
});

test('verdicts are per target', async (t) => {
  const f = await fixture();
  t.after(() => f.sql.close());
  await recordBackup(f.sql, manifest({ target: 'postgres' }), f.deps);
  await recordRestoreDrill(f.sql, drill({ target: 'postgres' }), f.deps);

  assert.equal((await verifyBackupPosture(f.sql, 'postgres', f.deps)).verdict, 'ok');
  assert.equal((await verifyBackupPosture(f.sql, 'n8n-config', f.deps)).verdict, 'missing');
});
