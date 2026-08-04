# D-0002 — SQLite is the test substrate, Postgres remains the production authority

Date: 2026-08-04 · Status: accepted · Owner: Agent 01 Chief Architect + Team C

## Context

The authoritative store for the organization is Supabase/Postgres with pgvector. No Postgres
server is reachable from this environment and `psql` is not installed, so the data layer could
either go untested or be tested against a different engine.

## Decision

One DDL file (`packages/core/sql/schema.sql`) is the single source of truth for production
Postgres. A tested translator (`packages/core/sql/dialect.ts`) derives a SQLite equivalent for
local tests, and a drift test asserts that every table and index in the Postgres DDL still exists
after translation.

## Consequences

- Data-layer *logic* — idempotency, transitions, concurrency, approval binding, memory scoping —
  is genuinely verified rather than merely written.
- The Postgres DDL itself is **never executed** in this build. Row-level security policies and
  audit-immutability grants are unrun. This is tracked as blocker B-09 and is the first action of
  Gate 2, not a detail to discover later.
- Any Postgres-only construct must be added to the translator's strip list with a test, or the
  drift test fails — the drift test is what stops the two dialects from silently diverging.
- Rejected alternative: skipping data tests until a server exists. That would have left the most
  correctness-critical component in the system completely unverified.
