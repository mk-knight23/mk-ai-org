# Team C — Data Layer (C1–C5) — Status

- **Team**: C1 Database Architect, C2 Migration Engineer, C3 Security Policy Engineer, C4 Memory Engineer, C5 Data Reliability Engineer (combined agent)
- **Owned directory**: `packages/core/` only. Plus this status file.
- **Date**: 2026-08-04
- **Runtime**: Node v26.5.0, native `.ts` type stripping, zero npm dependencies
- **Status**: **complete** for the SQLite/local path. The PostgreSQL production path is **implemented but not externally verified** (see "Not verified").

## Assignment

Build the authoritative data layer: production Postgres DDL, a single-source dual-dialect translator, SQLite and Postgres `SqlClient` adapters, the deterministic task state machine, the approval integrity service, the memory service, the migration runner, and the C5 data-reliability test suite.

## What was built

### Schema and dialects
| File | Purpose |
| --- | --- |
| `packages/core/sql/schema.sql` | Authoritative PostgreSQL DDL. 8 tables (`tasks`, `task_events`, `approvals`, `audit_log`, `cost_ledger`, `memory_records`, `integrations`, `dead_letters`), 22 named indexes, two extensions (`pgcrypto`, `vector`), NOT NULLs, named CHECK constraints driven by the frozen contract value lists, foreign keys with deliberate `CASCADE`/`RESTRICT`/`SET NULL` choices. `memory_records.embedding vector(1024)` is nullable by design. Bottom section holds the real, runnable least-privilege statements: `CREATE ROLE mk_app`, per-table `GRANT`/`REVOKE` (including `REVOKE UPDATE, DELETE ON audit_log FROM mk_app`), append-only `CREATE RULE ... DO INSTEAD NOTHING` rules for `audit_log`/`task_events`/`cost_ledger`, and row-level-security `ALTER TABLE ... ENABLE/FORCE ROW LEVEL SECURITY` + `CREATE POLICY` statements scoping tasks by `mk.operator` and memory by `mk.project`. |
| `packages/core/sql/dialect.ts` | `toSqlite(postgresDdl)` — a comment/string/dollar-quote-aware statement splitter, PostgreSQL-only statement stripper (GRANT/REVOKE/POLICY/ROLE/RULE/EXTENSION/`ALTER … ROW LEVEL SECURITY`/`CREATE INDEX … USING hnsw\|ivfflat`), and type rewrites (`TIMESTAMPTZ`→`TEXT`, `JSONB`→`TEXT`, `UUID`→`TEXT`, `NUMERIC(p,s)`→`REAL`, `vector(n)`→`BLOB`, `BOOLEAN`→`INTEGER`, `DEFAULT TRUE/FALSE`→`1/0`, `gen_random_uuid()`→`(lower(hex(randomblob(16))))`, `now()`→`(strftime(...))`). Exports the named exclusion lists `POSTGRES_EXTENSIONS` and `SQLITE_UNSUPPORTED_INDEXES`, plus `extractTableNames`, `extractIndexNames`, `extractExtensionNames`, `extractCheckValues` for the drift guards. Anything unrecognised is passed through so unsupported DDL fails loudly instead of vanishing. |
| `packages/core/sql/sqlite-client.ts` | `SqliteClient implements SqlClient` over `node:sqlite` `DatabaseSync`. Working and fully exercised. Foreign keys ON, boolean/Date/undefined bind normalisation, non-primitive binds refused (`BindTypeError`), nested transactions via SAVEPOINT, idempotent `close()`. |
| `packages/core/sql/pg-client.ts` | PostgreSQL adapter. `rewritePlaceholders()` (`?` → `$1..$n`, aware of literals, quoted identifiers, comments, dollar quoting) is pure and unit-tested. `PgClient` and `createPgClient()` lazily `import('pg')`. **Unverified — no test opens a connection.** |
| `packages/core/migrate.ts` | Applies `schema.sql` (Postgres) or its SQLite translation, tracked in `schema_migrations` with the sha256 of the Postgres source. Idempotent on re-run; editing an applied schema raises `SchemaDriftError`. |

### Services
| File | Purpose |
| --- | --- |
| `task-service.ts` + `task-repository.ts` | Deterministic state owner. `createTask` idempotent on `idempotency_key`; `transition` rejects anything absent from `LEGAL_TRANSITIONS` with `IllegalTransitionError` naming both states; state change + `task.state_changed` event + `audit_log` row are one transaction; optimistic concurrency via `UPDATE … WHERE state = ?` asserting `changes === 1` (loser gets `TransitionConflictError`); `recordCost` appends to `cost_ledger` and increments `tasks.spent_usd` atomically; entering `running` past `min(task.max_iterations, BUDGET.MAX_AGENT_ITERATIONS)` walks the two legal edges `queued → failed → quarantined` with the cap reason audited. |
| `approval-service.ts` | 32-byte `crypto.randomBytes` token, **base64url** encoded per decision record D-0008 (43 characters, so it fits Telegram's 64-byte `callback_data`; hex needed 64 and could not travel in an inline-keyboard button). `TOKEN_BYTES` unchanged, so entropy is unchanged at 256 bits — the encoding is shorter, not truncated, and a test decodes the token back to 32 bytes to prove it. Token returned once, only `sha256(token)` stored; `payload_hash` = sha256 of canonical JSON. `decide()` returns a discriminated result using `ApprovalFailureReason` for every rejection: `not_found`, `already_decided` (replay), `expired` (contract TTL), `token_mismatch` (`crypto.timingSafeEqual`), `payload_mismatch`, `unauthorized_user`, `self_approval`. `consume()` moves approved → consumed exactly once. `expireStale()` sweeps elapsed TTLs. |
| `canonical-json.ts` | Real canonicaliser: recursively sorted object keys, preserved array order, no insignificant whitespace, `undefined` handled, non-finite numbers / bigint / functions refused rather than coerced. |
| `memory-service.ts` + `memory-policy.ts` | Insert / retrieve / correct / soft-delete with provenance, confidence (0..1, CHECK-enforced), sensitivity, retention. Scoping invariants live in the SQL predicate, not in post-filtering. Corrections insert version+1 and stamp `corrected_at` + `superseded_by`; `history()` walks the chain. `searchSimilar()` exists but **always throws `NotSupportedError`** — it deliberately refuses to fall back to substring matching. `countMissingEmbeddings(project)` makes "is semantic retrieval ready?" measurable; it currently returns the full live count for every project. `EMBEDDING_DIMENSIONS = 1024` mirrors the DDL and is asserted equal to it. |
| `event-store.ts` | Append-only event + audit writer. `ON CONFLICT (idempotency_key) DO NOTHING` makes replay a genuine no-op and returns the stored envelope. |
| `dead-letter.ts` | Quarantines unprocessable events with payload, reason, attempts; `resolve()` closes without deleting evidence. |
| `integration-service.ts` + `integration-policy.ts` | Integration truthfulness matrix. `classification` is always recomputed from evidence by `classify()`, never accepted from the caller, so no path can record an inflated status. |
| `clock.ts`, `errors.ts`, `test-support.ts` | Injectable clock/ids, typed errors with stable `code` values, shared harness that builds every test database from `schema.sql` via `migrate()`. |

## Verification performed

Command (the only harness):

```
cd "/Users/mkazi/AI Automation July/mk-ai-org" && node --test "packages/core/**/*.test.ts"
```

### VERBATIM final test output (tail)

```
✔ foreign keys are enforced by default (0.498333ms)
✔ createTask persists the task in state received with zero spend (10.911167ms)
✔ createTask is idempotent: the same idempotency key returns the same task and one row (3.56925ms)
✔ createTask writes the task.received event and its audit row together (2.942792ms)
✔ an illegal transition is rejected and names both states (3.209459ms)
✔ a legal transition updates state and appends event plus audit in one unit (3.496416ms)
✔ transition on an unknown task id throws TaskNotFoundError (2.537459ms)
✔ two concurrent transitions from the same observed state: exactly one succeeds (3.584791ms)
✔ the losing concurrent transition leaves no event or audit row behind (3.206583ms)
✔ entering running consumes exactly one iteration (2.78075ms)
✔ entering running past the iteration cap quarantines the task with an audit reason (4.48475ms)
✔ the iteration cap is the stricter of the task cap and BUDGET.MAX_AGENT_ITERATIONS (0.108375ms)
✔ recordCost appends to the ledger and increments spent_usd atomically (2.949042ms)
✔ recordCost emits a cost.recorded event without leaking token counts as secrets (2.348125ms)
✔ recordCost against an unknown task throws and writes no ledger row (2.018042ms)
✔ a failure transition records the reason in tasks.failure (2.067834ms)
✔ terminal states accept no further transitions (2.355541ms)
ℹ tests 128
ℹ suites 0
ℹ pass 128
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 444.992209
```

**128 tests, 128 pass, 0 fail, 0 skipped, 0 todo.** Full transcript of all 136 lines is reproducible with the command above. Block regenerated from a fresh run after the D-0008 base64url token change; timings are from that run, not hand-edited.

### C5 mandatory reliability items — all present and passing
| Required item | Test |
| --- | --- |
| Idempotent task creation | `createTask is idempotent: the same idempotency key returns the same task and one row` |
| Duplicate event replay is a no-op | `a duplicate event replay is a no-op: no second event row and no second audit row` |
| Illegal transition rejected | `an illegal transition is rejected and names both states` |
| Concurrent transition conflict | `two concurrent transitions from the same observed state: exactly one succeeds` (+ `the losing concurrent transition leaves no event or audit row behind`) |
| Restart recovery | `restart recovery: an in-flight task is readable in its last persisted state after reopen` — closes the handle, reopens the same file, asserts state `running`, iterations, spend, event count, row counts and a full-database fingerprint, then resumes the task legally |
| Transaction rollback leaves no partial rows | `a throw inside a transaction leaves NO partial rows from that transaction` (+ `an idempotency-key collision inside a transaction rolls the whole unit back`) |
| Approval replay blocked | `replaying a spent token on an already-decided approval is refused` |
| Token fits the Telegram seam (D-0008) | `a minted token fits a Telegram callback payload, and a hex token would not` — budget derived from the 64-byte limit minus a conservative prefix reserve, and the test asserts a hex token *would* blow it so a revert fails the build |
| Encoding change did not cost entropy | `base64url encoding preserves the full 32 bytes of entropy and is not a truncation` |
| `token_hash` persistence unaffected | `the token_hash column still stores a 64-character sha256 hex digest, not the token` + `the token_hash CHECK constraint rejects a raw token written into the hash column` |
| Self-approval blocked | `self-approval by the requester is refused` (+ DB-level `the database itself refuses a self-approval row`) |
| Payload tamper blocked | `a payload changed after the request is refused as payload_mismatch` (+ `consume refuses a payload that changed between approval and execution`) |
| Memory scope isolation | `a query for one project never returns another project rows`, `a substring query cannot leak across the project boundary` |
| Backup / restore round trip | `backup and restore round trip: the copy has identical row counts and checksum` — copies the SQLite file, reopens the copy, verifies per-table row counts, a canonical content checksum, migration no-op, and that the restored database still enforces idempotency |

### Anti-drift guards
- Every table (8) declared in `schema.sql` is proven to exist in the SQLite database built from its translation, and the set of excluded tables is asserted to be **empty** (no allow-list for tables).
- Of 22 declared indexes, 21 are proven to exist in SQLite. The one exclusion (`idx_memory_embedding_hnsw`, the pgvector HNSW index) is declared by name in the exported `SQLITE_UNSUPPORTED_INDEXES`, and the test asserts that the set of indexes *actually* missing from SQLite **equals that list exactly** — so an undeclared drop fails the build rather than being silently tolerated. A second test asserts each excluded name still exists in the PostgreSQL DDL, so the exclusion list cannot rot into dead names that would mask a real omission.
- The guard was verified negatively, not just assumed: adding a synthetic second undeclared ANN index to the DDL makes the missing-set `["idx_memory_embedding_hnsw","idx_sneaky_ann"]`, which no longer equals the declared exclusion list, so the assertion fails as designed.
- Both required extensions (`pgcrypto`, `vector`) are asserted present in the DDL and absent from the SQLite output.
- `memory_records.embedding` is asserted to survive translation as a nullable `BLOB` column, and a row is proven insertable with `embedding IS NULL`.
- `EMBEDDING_DIMENSIONS` in `memory-policy.ts` is asserted equal to the `vector(1024)` width in `schema.sql`.
- 15 named enumerated CHECK constraints are compared value-for-value against `TASK_STATES`, `INTENTS`, `RISK_LEVELS`, `WORKERS`, `EVENT_TYPES`, `ACTIONS_REQUIRING_APPROVAL`, `APPROVAL_STATES`, `ALLOWED_PROVIDERS`, `MEMORY_SENSITIVITY` and the core integration enums.
- `migrate()` refuses to run against a database whose recorded schema checksum differs.

### Constraint compliance checks (run, results below)
- Line counts: largest file `reliability.test.ts` at 396 lines; all files < 400.
- Erasable-syntax scan: no `enum`, no `namespace`, no decorators, no parameter properties.
- Import scan: every relative import carries an explicit `.ts` extension; no non-`node:` static imports anywhere (the only dynamic import is the documented lazy `import('pg')`).
- Prohibited-provider scan using `findProhibitedMatches` from `packages/contracts/models.ts` over all 28 files in `packages/core`: **0 matches**.
- Frozen files untouched: `git status --porcelain` shows no modification to root `package.json`, `.env.example`, `.gitignore` or `packages/contracts/*`.

## Not verified

Everything in this section is honestly unproven in this build. Do not report any of it as working.

1. **`packages/core/sql/pg-client.ts` — the entire PostgreSQL adapter.** `pg` is not installed. No test opens a connection. `PgClient.all/get/run/exec/transaction/close` have never executed a query. Only `rewritePlaceholders()`/`countPlaceholders()` and the method-surface shape are tested. Requires `pnpm add pg` plus an integration test against a real server.
2. **`schema.sql` has never been executed by PostgreSQL.** It is only executed here after translation to SQLite. Syntax/semantics that SQLite tolerates or that the translator strips (RLS, rules, roles, grants, `NUMERIC` precision behaviour, `TIMESTAMPTZ` coercion, `ON DELETE RESTRICT` under concurrency) are unverified.
3. **All GRANT/REVOKE statements are unrun.** `REVOKE UPDATE, DELETE ON audit_log FROM mk_app` has never been applied. Append-only enforcement is verified only insofar as `ON DELETE RESTRICT` prevents orphaning audit rows in SQLite.
4. **All row-level-security policies are unrun.** `mk.operator` / `mk.project` isolation has never been tested against a live PostgreSQL session. Memory and task scoping is currently enforced by the SQL predicates in the services, not by the database.
5. **The `CREATE RULE … DO INSTEAD NOTHING` immutability rules are unrun.** SQLite has no equivalent; they were stripped.
6. **True multi-process concurrency is not tested.** `node:sqlite` `DatabaseSync` serialises writers, so the concurrency tests prove the *conditional-update contract* (stale `expectedFrom` loses cleanly) rather than OS-level parallel contention. Real contention behaviour on PostgreSQL is unverified.
7. **`NUMERIC` money arithmetic is only tested as SQLite `REAL`.** Assertions use a 1e-9 tolerance. PostgreSQL `NUMERIC` is exact and node-postgres returns it as a string; `rowToTask` coerces with `Number()`, which is correct for reads but has not been exercised against real `NUMERIC` output.
8. **Backup/restore is a cold-file-copy test only.** No `pg_dump`/`pg_restore`, no point-in-time recovery, no offsite verification.
9. **No load, volume or long-running soak testing.** Index effectiveness is asserted structurally (the index exists), never by query plan or timing.
10. **pgvector: the entire vector path is unrun.** `CREATE EXTENSION IF NOT EXISTS vector;` has never been executed. The `memory_records.embedding vector(1024)` column has never existed as a real pgvector column — locally it is a SQLite `BLOB` with no dimension enforcement and no distance operators. The `idx_memory_embedding_hnsw` HNSW index with `vector_cosine_ops` and `WITH (m = 16, ef_construction = 64)` has **never been built**, so its syntax, its build cost, its recall and its interaction with the partial `WHERE embedding IS NOT NULL` predicate are all unverified.
11. **No embedding has ever been generated.** No embedding provider is reachable in this build. `embedding IS NULL` for every row ever written, and `countMissingEmbeddings()` returns the full live count for every project. Semantic retrieval is therefore **not available**, and `MemoryService.searchSimilar()` throws `NotSupportedError` rather than degrading to keyword matching — a test asserts it refuses even when a substring search would have returned a matching row.
12. **The chosen embedding width of 1024 is a judgement call, not a documented fact.** It was not read from any provider's documentation during this build. Confirm the real per-model dimension before generating the first vector; a mismatch is a schema migration, not a code change.
13. **Cosine is assumed, not measured.** `vector_cosine_ops` was chosen on the assumption that retrieval compares direction rather than magnitude, and HNSW over IVFFlat because the table is empty and IVFFlat needs a representative population to build useful lists. Neither choice has been benchmarked.

## Blockers and contract findings

1. **`SqlClient` cannot be implemented over `pg` as frozen (needs a Gate 1 decision from Agent 01).** `packages/contracts/sql.ts` declares a synchronous surface (`all(): T[]`). `pg` has no synchronous API and one cannot be built without blocking the event loop. Rather than fake it, `pg-client.ts` defines and implements `AsyncSqlClient` — the exact async mirror — and documents the divergence at the top of the file. Options: (a) make `SqlClient` async and have `SqliteClient` return resolved promises, or (b) keep both interfaces and require call sites to target the async one. Not C's decision; flagged, not worked around.
2. **No PostgreSQL instance available** in this build, which is the root cause of items 1–8 above.
3. **`memory_records.sensitivity` and the `integrations.*` status enums are core-owned, not Gate 0 contracts.** If Agent 02 wants them frozen, they should move to `packages/contracts/`; the drift test already pins the DDL to whichever module owns them.

## Rollback

All work is confined to the new, previously empty directory `packages/core/` plus this status file. To roll back completely: `rm -rf packages/core coordination/status/team-c.md`. No shared, frozen or other-team file was created or modified.

## Next action

Provision PostgreSQL, install `pg`, then run `migrate()` with `dialect: 'postgres'` against it and add an integration test suite that (a) executes `schema.sql` verbatim, (b) applies the GRANT/REVOKE/RLS section, and (c) proves `audit_log` UPDATE/DELETE is actually refused for `mk_app`. Until that exists, items 1–5 above must be reported as unverified.
