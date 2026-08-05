/**
 * Backup and restore-drill verification. Owner: Team I (I3 backup / I4 restore).
 *
 * SCOPE: this is the runtime BOOKKEEPING and VERDICT layer. Taking backups is Team
 * B's shell tooling; this module decides whether what they produced is trustworthy:
 *   - is the newest backup fresh enough?
 *   - does its recorded checksum and size look sane, or did it silently truncate?
 *   - has a restore actually been drilled recently?
 *
 * An untested backup is not a backup. `restore.tested` is only recorded when a real
 * restore drill is reported by the caller — this module never infers it.
 */

import type { EventEnvelope } from '../contracts/events.ts';
import type { AsyncSqlClient } from '../contracts/sql.ts';
import { createEvent, RELIABILITY_ACTORS } from './event.ts';
import type { Clock } from './timing.ts';

export const BACKUP_MAX_AGE_HOURS = 24;
export const RESTORE_DRILL_MAX_AGE_DAYS = 7;
/** A backup smaller than this fraction of the previous one is treated as truncated. */
export const MIN_SIZE_RATIO = 0.5;
/** Below this byte count a dump is assumed to be an error page or empty file. */
export const MIN_PLAUSIBLE_BYTES = 1024;

export const BACKUP_VERDICTS = ['ok', 'stale', 'suspect', 'untested', 'missing'] as const;
export type BackupVerdictKind = (typeof BACKUP_VERDICTS)[number];

const SCHEMA = `
CREATE TABLE IF NOT EXISTS backup_manifests (
  id            TEXT PRIMARY KEY,
  target        TEXT NOT NULL,
  size_bytes    INTEGER NOT NULL,
  sha256        TEXT NOT NULL,
  taken_at_ms   INTEGER NOT NULL,
  location      TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS restore_drills (
  id            TEXT PRIMARY KEY,
  manifest_id   TEXT NOT NULL,
  target        TEXT NOT NULL,
  succeeded     INTEGER NOT NULL,
  rows_verified INTEGER NOT NULL,
  detail        TEXT NOT NULL,
  tested_at_ms  INTEGER NOT NULL
);
`;

export async function initBackupStore(sql: AsyncSqlClient): Promise<void> {
  await sql.exec(SCHEMA);
}

export interface BackupManifest {
  readonly id: string;
  readonly target: string;
  readonly size_bytes: number;
  readonly sha256: string;
  readonly taken_at_ms: number;
  readonly location: string;
}

export interface RestoreDrill {
  readonly id: string;
  readonly manifest_id: string;
  readonly target: string;
  readonly succeeded: number;
  readonly rows_verified: number;
  readonly detail: string;
  readonly tested_at_ms: number;
}

export interface BackupDeps {
  readonly clock: Clock;
  readonly newId?: () => string;
}

export async function recordBackup(
  sql: AsyncSqlClient,
  manifest: BackupManifest,
  deps: BackupDeps,
): Promise<EventEnvelope<BackupManifest>> {
  await sql.run(
    `INSERT INTO backup_manifests (id, target, size_bytes, sha256, taken_at_ms, location)
     VALUES (?,?,?,?,?,?)
     ON CONFLICT(id) DO UPDATE SET size_bytes = excluded.size_bytes, sha256 = excluded.sha256,
       taken_at_ms = excluded.taken_at_ms, location = excluded.location`,
    [
      manifest.id,
      manifest.target,
      manifest.size_bytes,
      manifest.sha256,
      manifest.taken_at_ms,
      manifest.location,
    ],
  );
  return createEvent<BackupManifest>(
    {
      type: 'backup.completed',
      idempotency_key: `backup.completed:${manifest.id}`,
      task_id: null,
      actor: RELIABILITY_ACTORS.backup,
      payload: manifest,
    },
    deps,
  );
}

export async function recordRestoreDrill(
  sql: AsyncSqlClient,
  drill: RestoreDrill,
  deps: BackupDeps,
): Promise<EventEnvelope<RestoreDrill>> {
  await sql.run(
    `INSERT INTO restore_drills (id, manifest_id, target, succeeded, rows_verified, detail, tested_at_ms)
     VALUES (?,?,?,?,?,?,?)
     ON CONFLICT(id) DO UPDATE SET succeeded = excluded.succeeded,
       rows_verified = excluded.rows_verified, detail = excluded.detail,
       tested_at_ms = excluded.tested_at_ms`,
    [
      drill.id,
      drill.manifest_id,
      drill.target,
      drill.succeeded,
      drill.rows_verified,
      drill.detail,
      drill.tested_at_ms,
    ],
  );
  return createEvent<RestoreDrill>(
    {
      type: 'restore.tested',
      idempotency_key: `restore.tested:${drill.id}`,
      task_id: null,
      actor: RELIABILITY_ACTORS.backup,
      payload: drill,
    },
    deps,
  );
}

export async function latestBackup(sql: AsyncSqlClient, target: string): Promise<BackupManifest | undefined> {
  return await sql.get<BackupManifest>(
    'SELECT * FROM backup_manifests WHERE target = ? ORDER BY taken_at_ms DESC LIMIT 1',
    [target],
  );
}

export async function previousBackup(sql: AsyncSqlClient, target: string): Promise<BackupManifest | undefined> {
  const rows = await sql.all<BackupManifest>(
    'SELECT * FROM backup_manifests WHERE target = ? ORDER BY taken_at_ms DESC LIMIT 2',
    [target],
  );
  return rows[1];
}

export async function latestSuccessfulDrill(sql: AsyncSqlClient, target: string): Promise<RestoreDrill | undefined> {
  return await sql.get<RestoreDrill>(
    'SELECT * FROM restore_drills WHERE target = ? AND succeeded = 1 ORDER BY tested_at_ms DESC LIMIT 1',
    [target],
  );
}

export interface BackupVerdict {
  readonly verdict: BackupVerdictKind;
  readonly reason: string;
  readonly backup_age_hours: number | null;
  readonly drill_age_days: number | null;
}

/**
 * Verdict order matters: a missing or corrupt-looking backup is reported before
 * staleness, and "untested" is reported last so it never masks a worse problem.
 */
export async function verifyBackupPosture(
  sql: AsyncSqlClient,
  target: string,
  deps: BackupDeps,
): Promise<BackupVerdict> {
  const now = deps.clock();
  const latest = await latestBackup(sql, target);
  if (latest === undefined) {
    return Object.freeze({
      verdict: 'missing' as BackupVerdictKind,
      reason: `no backup manifest recorded for "${target}"`,
      backup_age_hours: null,
      drill_age_days: null,
    });
  }

  const ageHours = (now - latest.taken_at_ms) / 3_600_000;
  const drill = await latestSuccessfulDrill(sql, target);
  const drillAgeDays = drill === undefined ? null : (now - drill.tested_at_ms) / 86_400_000;

  if (latest.size_bytes < MIN_PLAUSIBLE_BYTES) {
    return Object.freeze({
      verdict: 'suspect' as BackupVerdictKind,
      reason: `latest backup ${latest.id} is only ${latest.size_bytes} bytes (minimum plausible ${MIN_PLAUSIBLE_BYTES})`,
      backup_age_hours: ageHours,
      drill_age_days: drillAgeDays,
    });
  }
  if (!/^[0-9a-f]{64}$/.test(latest.sha256)) {
    return Object.freeze({
      verdict: 'suspect' as BackupVerdictKind,
      reason: `latest backup ${latest.id} has a malformed sha256 checksum`,
      backup_age_hours: ageHours,
      drill_age_days: drillAgeDays,
    });
  }
  const prev = await previousBackup(sql, target);
  if (prev !== undefined && prev.size_bytes > 0) {
    const ratio = latest.size_bytes / prev.size_bytes;
    if (ratio < MIN_SIZE_RATIO) {
      return Object.freeze({
        verdict: 'suspect' as BackupVerdictKind,
        reason: `latest backup shrank to ${(ratio * 100).toFixed(0)}% of the previous one (floor ${MIN_SIZE_RATIO * 100}%); possible truncation`,
        backup_age_hours: ageHours,
        drill_age_days: drillAgeDays,
      });
    }
  }
  if (ageHours > BACKUP_MAX_AGE_HOURS) {
    return Object.freeze({
      verdict: 'stale' as BackupVerdictKind,
      reason: `newest backup for "${target}" is ${ageHours.toFixed(1)}h old (limit ${BACKUP_MAX_AGE_HOURS}h)`,
      backup_age_hours: ageHours,
      drill_age_days: drillAgeDays,
    });
  }
  if (drill === undefined) {
    return Object.freeze({
      verdict: 'untested' as BackupVerdictKind,
      reason: `no successful restore drill recorded for "${target}": an untested backup is not a backup`,
      backup_age_hours: ageHours,
      drill_age_days: null,
    });
  }
  if ((drillAgeDays as number) > RESTORE_DRILL_MAX_AGE_DAYS) {
    return Object.freeze({
      verdict: 'untested' as BackupVerdictKind,
      reason: `last successful restore drill was ${(drillAgeDays as number).toFixed(1)} days ago (limit ${RESTORE_DRILL_MAX_AGE_DAYS})`,
      backup_age_hours: ageHours,
      drill_age_days: drillAgeDays,
    });
  }

  return Object.freeze({
    verdict: 'ok' as BackupVerdictKind,
    reason: `backup ${latest.id} is ${ageHours.toFixed(1)}h old and restore was drilled ${(drillAgeDays as number).toFixed(1)} days ago`,
    backup_age_hours: ageHours,
    drill_age_days: drillAgeDays,
  });
}
