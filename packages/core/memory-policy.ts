/**
 * Memory sensitivity levels.
 *
 * NOT a Gate 0 frozen contract: these values are owned by packages/core and are
 * cross-checked against the CHECK constraint in sql/schema.sql by
 * sql/dialect.test.ts, so the two cannot drift.
 */

export const MEMORY_SENSITIVITY = ['public', 'internal', 'confidential', 'secret'] as const;
export type MemorySensitivity = (typeof MEMORY_SENSITIVITY)[number];

/**
 * Declared width of memory_records.embedding, mirroring `vector(1024)` in
 * sql/schema.sql. sql/dialect.test.ts asserts the two agree, so changing one
 * without the other fails the build.
 *
 * 1024 is the widest common general-purpose text-embedding width across the
 * permitted (Chinese-only) providers, so a single column holds vectors from either
 * a hosted or a locally served model without a migration.
 *
 * UNVERIFIED: the exact per-model dimension was NOT read from provider
 * documentation during this build, and no embedding has ever been generated here.
 * Confirm the real width before writing the first vector -- a mismatch is a schema
 * migration, not a code change.
 */
export const EMBEDDING_DIMENSIONS = 1024;

/** Ascending order of restriction. Index doubles as the comparison rank. */
export function sensitivityRank(level: MemorySensitivity): number {
  return MEMORY_SENSITIVITY.indexOf(level);
}

export interface MemoryRecord {
  readonly id: string;
  /** Retrieval is always scoped to exactly one project. */
  readonly project: string;
  readonly content: string;
  /** Where this came from: a url, a task id, an operator id, a file path. */
  readonly provenance: string;
  /** 0..1 inclusive. Enforced by a CHECK constraint, not only by code. */
  readonly confidence: number;
  readonly sensitivity: MemorySensitivity;
  readonly created_by: string;
  readonly created_at: string;
  /** Set when a correction superseded this row. Corrected rows are history. */
  readonly corrected_at: string | null;
  readonly deleted_at: string | null;
  /** After this instant the row must never be returned by retrieval. */
  readonly retention_until: string | null;
  readonly superseded_by: string | null;
  readonly supersedes: string | null;
  readonly version: number;
}
