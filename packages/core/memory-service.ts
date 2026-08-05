/**
 * Project-scoped memory with provenance, confidence, sensitivity and retention.
 *
 * Retrieval invariants, all enforced in the SQL predicate rather than by filtering
 * in JS afterwards (so a future caller cannot forget them):
 *  - a query for project A can never return a project B row
 *  - soft-deleted rows are never returned
 *  - rows at or past retention_until are never returned
 *  - superseded (corrected) rows are never returned, but are never destroyed either
 */

import type { AsyncSqlClient } from '../contracts/sql.ts';
import type { Clock, IdSource } from './clock.ts';
import { systemClock, uuidSource } from './clock.ts';
import { MemoryNotFoundError, NotSupportedError } from './errors.ts';
import type { MemoryRecord, MemorySensitivity } from './memory-policy.ts';
import { EMBEDDING_DIMENSIONS, sensitivityRank } from './memory-policy.ts';

const MEMORY_COLUMNS = `id, project, content, provenance, confidence, sensitivity, created_by,
  created_at, corrected_at, deleted_at, retention_until, superseded_by, supersedes, version`;

/** Only rows that are live, undeleted, unexpired and not superseded. */
const LIVE_PREDICATE = `deleted_at IS NULL
  AND corrected_at IS NULL
  AND (retention_until IS NULL OR retention_until > ?)`;

export interface InsertMemoryInput {
  readonly project: string;
  readonly content: string;
  readonly provenance: string;
  readonly confidence: number;
  readonly createdBy: string;
  readonly sensitivity?: MemorySensitivity;
  readonly retentionUntil?: string | null;
}

export interface RetrieveMemoryQuery {
  readonly project: string;
  /** Case-insensitive substring match on content. Omit to return all live rows. */
  readonly contains?: string;
  /** Excludes rows more sensitive than this level. */
  readonly maxSensitivity?: MemorySensitivity;
  readonly minConfidence?: number;
  readonly limit?: number;
}

export interface SimilaritySearchQuery {
  readonly project: string;
  /** Query vector, expected to be EMBEDDING_DIMENSIONS long. */
  readonly embedding: readonly number[];
  readonly limit?: number;
  readonly maxSensitivity?: MemorySensitivity;
}

export interface CorrectMemoryInput {
  readonly content: string;
  readonly provenance: string;
  readonly confidence: number;
  readonly correctedBy: string;
  readonly sensitivity?: MemorySensitivity;
  readonly retentionUntil?: string | null;
}

export interface MemoryServiceDeps {
  readonly client: AsyncSqlClient;
  readonly clock?: Clock;
  readonly ids?: IdSource;
}

function rowToMemory(row: Record<string, unknown>): MemoryRecord {
  const orNull = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));
  return {
    id: String(row.id),
    project: String(row.project),
    content: String(row.content),
    provenance: String(row.provenance),
    confidence: Number(row.confidence),
    sensitivity: row.sensitivity as MemorySensitivity,
    created_by: String(row.created_by),
    created_at: String(row.created_at),
    corrected_at: orNull(row.corrected_at),
    deleted_at: orNull(row.deleted_at),
    retention_until: orNull(row.retention_until),
    superseded_by: orNull(row.superseded_by),
    supersedes: orNull(row.supersedes),
    version: Number(row.version),
  };
}

export class MemoryService {
  #client: AsyncSqlClient;
  #clock: Clock;
  #ids: IdSource;

  constructor(deps: MemoryServiceDeps) {
    this.#client = deps.client;
    this.#clock = deps.clock ?? systemClock;
    this.#ids = deps.ids ?? uuidSource;
  }

  async insert(input: InsertMemoryInput): Promise<MemoryRecord> {
    if (!Number.isFinite(input.confidence) || input.confidence < 0 || input.confidence > 1) {
      throw new RangeError(`confidence must be within 0..1, received ${String(input.confidence)}`);
    }
    const id = this.#ids.next();
    const now = this.#clock.now();
    await this.#client.run(
      `INSERT INTO memory_records (id, project, content, provenance, confidence, sensitivity,
         created_by, created_at, corrected_at, deleted_at, retention_until, superseded_by, supersedes, version)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, NULL, NULL, 1)`,
      [
        id,
        input.project,
        input.content,
        input.provenance,
        input.confidence,
        input.sensitivity ?? 'internal',
        input.createdBy,
        now,
        input.retentionUntil ?? null,
      ],
    );
    return this.requireById(id);
  }

  /** Raw fetch including history rows. Use retrieve() for anything user-facing. */
  async getById(id: string): Promise<MemoryRecord | undefined> {
    const row = await this.#client.get<Record<string, unknown>>(
      `SELECT ${MEMORY_COLUMNS} FROM memory_records WHERE id = ?`,
      [id],
    );
    return row === undefined ? undefined : rowToMemory(row);
  }

  async requireById(id: string): Promise<MemoryRecord> {
    const record = await this.getById(id);
    if (record === undefined) throw new MemoryNotFoundError(id);
    return record;
  }

  /** Scoped retrieval. See the invariants at the top of this file. */
  async retrieve(query: RetrieveMemoryQuery): Promise<MemoryRecord[]> {
    const now = this.#clock.now();
    const params: unknown[] = [query.project, now];
    let sql = `SELECT ${MEMORY_COLUMNS} FROM memory_records WHERE project = ? AND ${LIVE_PREDICATE}`;

    if (query.contains !== undefined && query.contains.length > 0) {
      sql += ' AND lower(content) LIKE ?';
      params.push(`%${query.contains.toLowerCase()}%`);
    }
    if (query.minConfidence !== undefined) {
      sql += ' AND confidence >= ?';
      params.push(query.minConfidence);
    }
    if (query.maxSensitivity !== undefined) {
      const allowed = ['public', 'internal', 'confidential', 'secret'].filter(
        (level) => sensitivityRank(level as MemorySensitivity) <= sensitivityRank(query.maxSensitivity as MemorySensitivity),
      );
      sql += ` AND sensitivity IN (${allowed.map(() => '?').join(',')})`;
      params.push(...allowed);
    }

    sql += ' ORDER BY created_at DESC, id DESC';
    if (query.limit !== undefined) {
      sql += ' LIMIT ?';
      params.push(query.limit);
    }

    const rows = await this.#client.all<Record<string, unknown>>(sql, params);
    return rows.map(rowToMemory);
  }

  /**
   * NOT IMPLEMENTED, and deliberately so. Always throws NotSupportedError.
   *
   * Semantic retrieval needs three things that do not exist in this build:
   *  1. an embedding provider -- none is reachable, so no embedding has ever been
   *     generated and memory_records.embedding is NULL for every row;
   *  2. the pgvector `<=>` cosine operator and the HNSW index -- present in
   *     schema.sql but never executed, because there is no PostgreSQL instance;
   *  3. a vector type in the local database -- SQLite has none, so the translated
   *     column is a BLOB with no dimension check and no distance operators.
   *
   * The one thing this MUST NOT do is quietly fall back to the substring matching in
   * retrieve(). A caller asking for cosine similarity and silently receiving keyword
   * hits would be told a semantic search happened when it did not -- exactly the class
   * of false completion claim this system is built to prevent. So it refuses loudly.
   *
   * To implement: wire an embedding provider, backfill embeddings, run schema.sql
   * against pgvector-enabled PostgreSQL, then replace this body with an
   * `ORDER BY embedding <=> ?` query that keeps every scoping invariant in
   * LIVE_PREDICATE. Until then, callers should use retrieve().
   */
  searchSimilar(query: SimilaritySearchQuery): never {
    throw new NotSupportedError(
      'semantic memory search is not implemented: no embedding provider is reachable in ' +
        'this build, memory_records.embedding is NULL for every row, and the local SQLite ' +
        'database has no vector operators. Refusing to fall back to substring matching, ' +
        'which would silently answer a cosine query with keyword hits. ' +
        `(requested project "${query.project}", ${query.embedding.length}-dimension query ` +
        `vector, schema expects ${EMBEDDING_DIMENSIONS}). Use retrieve() instead.`,
    );
  }

  /**
   * How many live rows in a project still have no embedding. Exists so the honest
   * answer to "is semantic retrieval ready?" is measurable rather than asserted.
   * Currently returns the full live count for every project.
   */
  async countMissingEmbeddings(project: string): Promise<number> {
    const row = await this.#client.get<{ n: number }>(
      `SELECT COUNT(*) AS n FROM memory_records
        WHERE project = ? AND embedding IS NULL AND ${LIVE_PREDICATE}`,
      [project, this.#clock.now()],
    );
    return row === undefined ? 0 : Number(row.n);
  }

  /**
   * Corrections never overwrite. A new row is inserted at version+1 and the old
   * row is stamped corrected_at + superseded_by, preserving the full chain.
   */
  correct(
    id: string,
    input: CorrectMemoryInput,
  ): Promise<{ previous: MemoryRecord; current: MemoryRecord }> {
    return this.#client.transaction(async () => {
      const previous = await this.requireById(id);
      if (previous.corrected_at !== null) {
        throw new Error(
          `memory ${id} was already corrected by ${String(previous.superseded_by)}; correct the current version instead`,
        );
      }
      const now = this.#clock.now();
      const newId = this.#ids.next();

      await this.#client.run(
        `INSERT INTO memory_records (id, project, content, provenance, confidence, sensitivity,
           created_by, created_at, corrected_at, deleted_at, retention_until, superseded_by, supersedes, version)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, NULL, ?, ?)`,
        [
          newId,
          previous.project,
          input.content,
          input.provenance,
          input.confidence,
          input.sensitivity ?? previous.sensitivity,
          input.correctedBy,
          now,
          input.retentionUntil ?? previous.retention_until,
          previous.id,
          previous.version + 1,
        ],
      );

      const stamped = await this.#client.run(
        'UPDATE memory_records SET corrected_at = ?, superseded_by = ? WHERE id = ? AND corrected_at IS NULL',
        [now, newId, previous.id],
      );
      if (stamped.changes !== 1) {
        throw new Error(`concurrent correction detected on memory ${previous.id}`);
      }

      return {
        previous: await this.requireById(previous.id),
        current: await this.requireById(newId),
      };
    });
  }

  /** Soft delete. The row stays for audit; retrieval will never return it again. */
  async softDelete(id: string): Promise<MemoryRecord> {
    const now = this.#clock.now();
    const updated = await this.#client.run(
      'UPDATE memory_records SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL',
      [now, id],
    );
    if (updated.changes !== 1 && (await this.getById(id)) === undefined) {
      throw new MemoryNotFoundError(id);
    }
    return this.requireById(id);
  }

  /** Full version chain for a record, oldest first. History is never destroyed. */
  async history(id: string): Promise<MemoryRecord[]> {
    const chain: MemoryRecord[] = [];
    let cursor: MemoryRecord | undefined = await this.requireById(id);
    // Walk backwards to the original.
    while (cursor !== undefined && cursor.supersedes !== null) {
      cursor = await this.getById(cursor.supersedes);
    }
    // Then forwards through the successors.
    while (cursor !== undefined) {
      chain.push(cursor);
      cursor = cursor.superseded_by === null ? undefined : await this.getById(cursor.superseded_by);
    }
    return chain;
  }
}
