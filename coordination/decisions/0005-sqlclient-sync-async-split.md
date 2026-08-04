# D-0005 — SqlClient is synchronous and cannot reach Postgres; the async contract is additive

Date: 2026-08-04 · Status: accepted, with a recorded consequence · Owner: Agent 01 Chief Architect

## Context

I froze `SqlClient` in `packages/contracts/sql.ts` at Gate 0 with a **synchronous** signature
(`all(): T[]`), because Node 26 ships `node:sqlite` with a synchronous `DatabaseSync` API and that
let the data layer be genuinely tested with zero dependencies before any server existed.

Team C then hit the consequence while writing the production adapter and reported it rather than
working around it: **`node-postgres` has no synchronous API, and one cannot be built without
blocking the event loop.** A truthful Postgres adapter therefore cannot implement `SqlClient` as
frozen. Team C implemented `AsyncSqlClient` in `pg-client.ts` and documented the divergence
instead of faking a synchronous surface — the correct call.

This is a design error in the frozen contract, made by the Chief Architect, found by an
implementation team. Recording it that plainly is the point.

## Decision

1. Add `AsyncSqlClient` to the contract as the **production** surface — an exact async mirror.
   This is additive, so nothing already built breaks.
2. Keep `SqlClient` as the synchronous, SQLite-backed surface the Phase 1 services and all 400+
   tests are written against.
3. **Do not** convert the service layer in this build. The conversion is mechanical but touches
   every function in `packages/core/`, `packages/reliability/` and their entire test suites. Doing
   it now, unreviewed and unverifiable against a Postgres instance that does not exist, would
   trade a well-tested SQLite path for an untested async path and prove nothing.
4. Record the gap as **blocker B-10** and state it in the acceptance matrix, so nobody reads
   "authoritative state works" as "authoritative state works on Postgres".

## Consequences

- **The Phase 1 core runs on SQLite only.** Every data-layer guarantee — idempotency, legal
  transitions, optimistic concurrency, approval binding, memory scoping, restart recovery — is
  real and tested, but tested against SQLite through the sync interface.
- Moving to Postgres is a **port, not a configuration change**. Estimated shape of the work:
  make every `core`/`reliability` service method async, `await` every client call, convert
  `transaction(fn)` callbacks to async, and update every test. The schema-drift test and the
  service test suites are what make that port safe to attempt.
- The alternative I rejected — leaving the contract sync and quietly shipping a Postgres adapter
  that lies about its shape — would have produced a system that appears production-ready and
  fails on first real query. That is precisely the failure this program is built to prevent.
- Lesson for Phase 2 contract freezes: choosing an interface shape from what the *test* substrate
  offers, rather than from what the *production* dependency requires, is how a contract ends up
  unimplementable. The production dependency should have set the signature.
