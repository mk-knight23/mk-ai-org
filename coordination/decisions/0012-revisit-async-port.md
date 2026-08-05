# D-0012 — Revising D-0005: the async port IS verifiable, so do it

Date: 2026-08-05 · Status: accepted · Supersedes the deferral in D-0005 · Owner: Agent 01 Chief Architect

## What I got wrong

D-0005 recorded that `SqlClient` was frozen synchronous, that `node-postgres` has no synchronous API,
and that the service layer therefore could not reach Postgres. I added `AsyncSqlClient` as the
production surface but **deferred the port**, on this reasoning:

> Doing it now, unreviewed and unverifiable against a Postgres instance that does not exist, would
> trade a well-tested SQLite path for an untested async path and prove nothing.

The "unverifiable" half of that is false, and I should have seen it at the time.

An async port is verified by **running the existing test suite against an async adapter**. If
`AsyncSqliteClient` wraps `node:sqlite` and returns resolved promises, then every one of the current
tests — idempotency, legal transitions, optimistic concurrency, approval binding, memory scoping,
restart recovery, transaction rollback — exercises the *async* code paths. What that does not prove
is Postgres wire behaviour: real connection handling, real transaction semantics under a real
server, `NUMERIC` precision, and whether the DDL applies at all. Those remain blocked on B-09.

So the port splits cleanly into a part that is verifiable here and a part that is not, and I
conflated them. The genuinely unverifiable residue is much smaller than I claimed.

## Decision

Do the port now. Convert the service layer to `AsyncSqlClient`, keep `SqliteClient` available behind
an async facade so the whole suite still runs offline, and leave `PgClient` as the one component that
stays unverified until a Postgres instance exists.

## Why now rather than in Phase 2

- The safety net is at its strongest it will ever be: **964 tests, a clean type check, and
  `erasableSyntaxOnly` enforcing the syntax rules mechanically.** A mechanical, wide refactor is
  exactly the kind of change that suite exists to make survivable, and the type checker will catch
  every missed `await` site that returns a `Promise` where a value is expected.
- Every month this waits, more code is written against the synchronous surface and the port gets
  larger. It is already the single largest blocker between this repo and production.
- Deferring twice for the same reason, when the reason has been shown to be partly wrong, is how a
  known-necessary migration becomes permanent debt.

## What must not happen

- **No test may be weakened to accommodate async.** A test that becomes flaky under promises is
  reporting a real ordering assumption, not an inconvenience.
- **No behaviour change.** This is a signature change. If the port reveals a genuine logic bug, that
  is a finding to report separately, not to fix silently inside a refactor.
- **`PgClient` stays honestly unverified.** Nothing about this port licenses describing Postgres as
  working. B-09 and the Postgres half of B-10 remain open.
- The `@ts-expect-error` on the absent `pg` import stays and stays self-expiring.

## The lesson worth keeping

I deferred a necessary migration on a reason that sounded rigorous — "unverifiable" — without
checking whether it was true. It was half true, and the half that was false was the half that
mattered. Caution is not automatically the conservative choice: declining to act has costs that
compound quietly, and "we cannot verify it" deserves the same scrutiny as "it works".
