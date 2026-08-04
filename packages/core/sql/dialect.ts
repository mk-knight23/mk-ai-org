/**
 * One schema, two dialects.
 *
 * `sql/schema.sql` is authoritative PostgreSQL DDL. `toSqlite()` translates that
 * exact text into DDL that `node:sqlite` accepts, so the local test database and
 * the production database can never be built from different sources.
 *
 * The translation is deliberately conservative: anything it does not recognise is
 * passed through unchanged so that unsupported DDL fails loudly at CREATE time
 * instead of being silently dropped.
 *
 * Where SQLite genuinely has no equivalent (extensions, pgvector access methods) the
 * omission is declared in an exported, test-asserted list rather than left implicit.
 * See POSTGRES_EXTENSIONS and SQLITE_UNSUPPORTED_INDEXES below.
 */

export const DIALECTS = ['postgres', 'sqlite'] as const;
export type Dialect = (typeof DIALECTS)[number];

/**
 * Extensions schema.sql requires. All are stripped for SQLite, which has no
 * extension mechanism. Asserted against the DDL by dialect.test.ts so this list
 * cannot silently fall out of date.
 */
export const POSTGRES_EXTENSIONS: readonly string[] = Object.freeze(['pgcrypto', 'vector']);

/**
 * Indexes that deliberately have NO SQLite equivalent and are therefore absent
 * from the translated schema.
 *
 * This list exists so the drift test can assert the exclusion EXPLICITLY rather
 * than quietly skipping objects. dialect.test.ts asserts that the set of indexes
 * present in the PostgreSQL DDL but missing from SQLite equals this list exactly,
 * so accidentally dropping any other index still fails the build.
 *
 *  - idx_memory_embedding_hnsw: pgvector HNSW access method. SQLite has no vector
 *    index type and no cosine operator, so approximate nearest neighbour search is
 *    simply not available locally.
 */
export const SQLITE_UNSUPPORTED_INDEXES: readonly string[] = Object.freeze([
  'idx_memory_embedding_hnsw',
]);

/**
 * Statements that only exist in PostgreSQL. They are removed for SQLite.
 * Matched against a whitespace-collapsed, lowercased statement.
 */
const POSTGRES_ONLY_STATEMENTS: readonly RegExp[] = Object.freeze([
  /^create\s+extension\b/,
  /^drop\s+extension\b/,
  /^create\s+role\b/,
  /^drop\s+role\b/,
  /^create\s+(or\s+replace\s+)?rule\b/,
  /^drop\s+rule\b/,
  /^create\s+policy\b/,
  /^drop\s+policy\b/,
  /^grant\b/,
  /^revoke\b/,
  /^comment\s+on\b/,
  /^alter\s+default\s+privileges\b/,
  /^alter\s+table\s+.*\brow\s+level\s+security$/,
  /^set\s+/,
  /^select\s+pg_/,
  // pgvector access methods. SQLite has no vector index type; see
  // SQLITE_UNSUPPORTED_INDEXES for the named, test-asserted exclusion.
  /^create\s+(unique\s+)?index\s+.*\busing\s+(hnsw|ivfflat)\b/,
]);

/** Ordered type/function rewrites. Order matters; see the gen_random_uuid note. */
const TYPE_REWRITES: readonly (readonly [RegExp, string])[] = Object.freeze([
  // Functions first: gen_random_uuid must be rewritten before the bare UUID rule
  // so no partial-token surprises are possible.
  [/\bgen_random_uuid\s*\(\s*\)/gi, '(lower(hex(randomblob(16))))'],
  [/\bnow\s*\(\s*\)/gi, "(strftime('%Y-%m-%dT%H:%M:%fZ','now'))"],
  [/\bcurrent_timestamp\b/gi, "(strftime('%Y-%m-%dT%H:%M:%fZ','now'))"],
  // Types.
  [/\btimestamptz\b/gi, 'TEXT'],
  [/\btimestamp\s+with\s+time\s+zone\b/gi, 'TEXT'],
  [/\btimestamp\s+without\s+time\s+zone\b/gi, 'TEXT'],
  [/\bjsonb\b/gi, 'TEXT'],
  [/\bjson\b/gi, 'TEXT'],
  [/\buuid\b/gi, 'TEXT'],
  // pgvector column type. Degraded to BLOB so the column still EXISTS locally and
  // inserts naming it keep working. SQLite cannot enforce the dimension and has no
  // distance operators, so the local database can store an embedding but can never
  // search one -- see MemoryService.searchSimilar, which refuses rather than faking it.
  [/\bvector\s*\(\s*\d+\s*\)/gi, 'BLOB'],
  [/\bnumeric\s*\(\s*\d+\s*(?:,\s*\d+\s*)?\)/gi, 'REAL'],
  [/\bdecimal\s*\(\s*\d+\s*(?:,\s*\d+\s*)?\)/gi, 'REAL'],
  [/\bnumeric\b/gi, 'REAL'],
  [/\bdouble\s+precision\b/gi, 'REAL'],
  [/\bboolean\b/gi, 'INTEGER'],
  // Boolean literals used as defaults.
  [/\bdefault\s+true\b/gi, 'DEFAULT 1'],
  [/\bdefault\s+false\b/gi, 'DEFAULT 0'],
]);

type ScanMode = 'code' | 'line-comment' | 'block-comment' | 'single' | 'double' | 'dollar';

/**
 * Splits DDL into statements, discarding comments. Respects single quotes,
 * double-quoted identifiers, `--` line comments, block comments and `$tag$`
 * dollar quoting, so a `;` inside any of those never terminates a statement.
 */
export function splitStatements(ddl: string): string[] {
  const out: string[] = [];
  let buf = '';
  let mode: ScanMode = 'code';
  let dollarTag = '';
  let i = 0;

  while (i < ddl.length) {
    const ch = ddl[i] as string;
    const next = ddl[i + 1] ?? '';

    if (mode === 'line-comment') {
      if (ch === '\n') {
        mode = 'code';
        buf += '\n';
      }
      i += 1;
      continue;
    }
    if (mode === 'block-comment') {
      if (ch === '*' && next === '/') {
        mode = 'code';
        i += 2;
        continue;
      }
      i += 1;
      continue;
    }
    if (mode === 'single') {
      buf += ch;
      if (ch === "'") mode = next === "'" ? 'single' : 'code';
      if (ch === "'" && next === "'") {
        buf += next;
        i += 2;
        continue;
      }
      i += 1;
      continue;
    }
    if (mode === 'double') {
      buf += ch;
      if (ch === '"') mode = 'code';
      i += 1;
      continue;
    }
    if (mode === 'dollar') {
      if (ddl.startsWith(dollarTag, i)) {
        buf += dollarTag;
        i += dollarTag.length;
        mode = 'code';
        continue;
      }
      buf += ch;
      i += 1;
      continue;
    }

    // mode === 'code'
    if (ch === '-' && next === '-') {
      mode = 'line-comment';
      i += 2;
      continue;
    }
    if (ch === '/' && next === '*') {
      mode = 'block-comment';
      i += 2;
      continue;
    }
    if (ch === "'") {
      mode = 'single';
      buf += ch;
      i += 1;
      continue;
    }
    if (ch === '"') {
      mode = 'double';
      buf += ch;
      i += 1;
      continue;
    }
    if (ch === '$') {
      const tag = /^\$[A-Za-z_]*\$/.exec(ddl.slice(i));
      if (tag) {
        dollarTag = tag[0];
        mode = 'dollar';
        buf += dollarTag;
        i += dollarTag.length;
        continue;
      }
    }
    if (ch === ';') {
      const trimmed = buf.trim();
      if (trimmed.length > 0) out.push(trimmed);
      buf = '';
      i += 1;
      continue;
    }
    buf += ch;
    i += 1;
  }

  const tail = buf.trim();
  if (tail.length > 0) out.push(tail);
  return out;
}

/** True when a statement has no SQLite equivalent and must be dropped. */
export function isPostgresOnlyStatement(statement: string): boolean {
  const normalised = statement.replace(/\s+/g, ' ').trim().toLowerCase();
  return POSTGRES_ONLY_STATEMENTS.some((re) => re.test(normalised));
}

/** Applies the type/function rewrites to a single statement. */
export function rewriteTypes(statement: string): string {
  return TYPE_REWRITES.reduce<string>(
    (acc, [pattern, replacement]) => acc.replace(pattern, replacement),
    statement,
  );
}

/**
 * Translates authoritative PostgreSQL DDL into SQLite DDL.
 * Every CREATE TABLE and CREATE INDEX survives; PostgreSQL-only statements do not.
 */
export function toSqlite(postgresDdl: string): string {
  const kept = splitStatements(postgresDdl)
    .filter((statement) => !isPostgresOnlyStatement(statement))
    .map((statement) => rewriteTypes(statement));
  return kept.length === 0 ? '' : `${kept.join(';\n')};\n`;
}

const TABLE_RE = /^create\s+table\s+(?:if\s+not\s+exists\s+)?([a-z0-9_."]+)/i;
const INDEX_RE = /^create\s+(?:unique\s+)?index\s+(?:if\s+not\s+exists\s+)?([a-z0-9_."]+)/i;
const EXTENSION_RE = /^create\s+extension\s+(?:if\s+not\s+exists\s+)?([a-z0-9_."]+)/i;

function unquote(identifier: string): string {
  return identifier.replace(/"/g, '').replace(/^public\./i, '');
}

/** Every table name declared by the DDL, in declaration order. */
export function extractTableNames(ddl: string): string[] {
  return splitStatements(ddl)
    .map((statement) => TABLE_RE.exec(statement.replace(/\s+/g, ' ').trim()))
    .filter((match): match is RegExpExecArray => match !== null)
    .map((match) => unquote(match[1] as string));
}

/** Every extension the DDL requires, in declaration order. */
export function extractExtensionNames(ddl: string): string[] {
  return splitStatements(ddl)
    .map((statement) => EXTENSION_RE.exec(statement.replace(/\s+/g, ' ').trim()))
    .filter((match): match is RegExpExecArray => match !== null)
    .map((match) => unquote(match[1] as string));
}

/** Every explicitly named index declared by the DDL, in declaration order. */
export function extractIndexNames(ddl: string): string[] {
  return splitStatements(ddl)
    .map((statement) => INDEX_RE.exec(statement.replace(/\s+/g, ' ').trim()))
    .filter((match): match is RegExpExecArray => match !== null)
    .map((match) => unquote(match[1] as string));
}

/**
 * Values of a named enumerated CHECK constraint, e.g.
 * `CONSTRAINT tasks_state_valid CHECK (state IN ('a','b'))` -> ['a','b'].
 * Used by dialect.test.ts to prove the DDL has not drifted from the contracts.
 */
export function extractCheckValues(ddl: string, constraintName: string): string[] {
  const flat = ddl.replace(/--[^\n]*\n/g, '\n').replace(/\s+/g, ' ');
  const re = new RegExp(
    `CONSTRAINT\\s+${constraintName}\\s+CHECK\\s*\\(\\s*[a-z0-9_]+\\s+IN\\s*\\(([^)]*)\\)`,
    'i',
  );
  const match = re.exec(flat);
  if (match === null) return [];
  return Array.from((match[1] as string).matchAll(/'((?:[^']|'')*)'/g)).map((m) =>
    (m[1] as string).replace(/''/g, "'"),
  );
}
