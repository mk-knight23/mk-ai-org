# Async port (blocker B-10) — status

Date: 2026-08-05 · Implements D-0012 · Owner: Async Migration Engineer

The service layer now speaks `AsyncSqlClient`. `SqliteClient` keeps its synchronous
surface and its tests unchanged; a new `AsyncSqliteClient` wraps it so the whole suite
still runs offline against `node:sqlite`.

**This port is incomplete at the repository level.** `tests/redteam/` was explicitly out of
scope and has not been converted, so it does not compile or pass. Numbers and remediation
are in "What is still red" below. Nothing here should be read as "the repo is green".

---

## 1. What changed, per package

### `packages/core/`

New:

- `sql/async-sqlite-client.ts` — `AsyncSqliteClient`, an `AsyncSqlClient` facade over the
  existing `SqliteClient`. Holds the transaction lock described in section 2.
- `sql/async-sqlite-client.test.ts` — 13 new tests, all of them about the async model
  itself (rollback under rejection, interleaving, concurrent transactions, deadlock
  freedom). These are the only tests added anywhere.

Converted to `AsyncSqlClient` (signature change only):

- `migrate.ts`, `task-repository.ts`, `event-store.ts`
- `task-service.ts` (`TaskService`), `approval-service.ts` (`ApprovalService`),
  `memory-service.ts` (`MemoryService`), `dead-letter.ts` (`DeadLetterQueue`),
  `integration-service.ts` (`IntegrationService`)
- `test-support.ts` — `createHarness`/`createFileHarness`/`createApprovalFixture` now
  return promises and `Harness.dispose()` is async.

Untouched on purpose: `sql/sqlite-client.ts` and its 10 tests (still the synchronous
`SqlClient`), `sql/dialect.ts`, `sql/pg-client.ts`, `canonical-json.ts`, `clock.ts`,
`errors.ts`, `memory-policy.ts`, `integration-policy.ts`.

`MemoryService.searchSimilar()` stays synchronous. It throws `NotSupportedError` and never
touches the database, so making it async would have been a gratuitous signature change.

### `packages/reliability/`

New:

- `async-sqlite-client.ts` — `createAsyncSqliteClient`, exported from `index.ts` alongside
  the existing `createSqliteClient`.

Converted: `dead-letter.ts`, `emergency-stop.ts`, `backup-verify.ts`, and `health.ts`
(`HealthDeps.sql` is now `AsyncSqlClient | null`; `checkPostgres` awaits).

Untouched: `circuit-breaker.ts`, `retry.ts`, `timing.ts`, `event.ts`, `fakes.ts`,
`supervisor.ts`, `update-pipeline.ts`, `rollback.ts`, `budget-guard.ts`,
`health-endpoints.ts`, and the synchronous `sqlite-client.ts`.

**The two async adapters are not the same and must not be merged.** `packages/core` nests
transactions with SAVEPOINTs; `packages/reliability` has always had a nested call *join*
the enclosing transaction. That difference is pre-existing behaviour and was preserved.
The locking primitive is duplicated between them because `packages/reliability` depends on
nothing outside `packages/contracts`, and importing core to save sixty lines would trade an
architectural property for a small convenience. Both files say so, and each points at the
other.

### `packages/task-service/`

Converted: `budget.ts`, `probes.ts`, `control.ts`, `intake.ts`, `report.ts`,
`approval-routes.ts`, `routes.ts`, `wiring.ts`, `server.ts`, `test-support.ts`.
`buildServices()` and `Services.close()` are now async; `Route.handler` already permitted
`Promise<RouteResponse>`, so the route table needed no contract change.

Untouched: `classify.ts`, `config.ts`, `route-kit.ts`, `telegram-adapter.ts`.

#### One seam could not be ported, and it is the residue of B-10

`ApprovalLookup.findByTokenHash` in `packages/telegram/approval-verify.ts` is declared
**synchronous**, and `verifyDecisionToken` consumes it synchronously. `createApprovalLookup`
in `telegram-adapter.ts` therefore cannot await, and `PgClient` exposes no synchronous
surface.

Rather than fake it, `Services` gained an explicit, documented field:

```ts
readonly syncClient: SqlClient | null;
```

populated from `AsyncSqliteClient.sync` when the service opens its own database, and `null`
when a client is injected. It is SQLite-only by construction. Everything else in the service
layer now reaches the database through `client` and could run on PostgreSQL; **this one seam
still cannot.** Closing it means making `ApprovalLookup` async, which is a change to
`packages/telegram` and was out of scope. B-10 is narrowed, not closed.

---

## 2. Transactions and interleaving — the analysis

### The problem

`SqliteClient.transaction(fn)` was atomic for free: `fn` was synchronous, so nothing could
run between `BEGIN` and `COMMIT`. The async signature destroys that. `await fn()` yields the
event loop while a transaction is open, and **a SQLite transaction is a property of the
connection, not of the caller**. Two concrete hazards follow:

1. A write issued by unrelated code while a transaction is open lands *inside* that
   transaction, and is committed — or rolled back — with it. A rollback then destroys a
   write whose author believed it had succeeded.
2. A second `transaction()` entered while the first is open observes `depth > 0`, believes
   itself nested, and issues a `SAVEPOINT` inside a transaction it does not own. The
   `COMMIT`/`RELEASE` ordering then unwinds incoherently.

Neither is hypothetical. The HTTP server handles requests concurrently against one client,
so two in-flight requests is the normal case.

### The fix

Two halves, both required:

- **A FIFO mutex.** An outermost transaction holds it from `BEGIN` to `COMMIT`/`ROLLBACK`.
  Operations that are not part of that transaction queue behind it.
- **An `AsyncLocalStorage` frame.** Operations issued from inside the transaction callback —
  including from anything it awaits — carry the transaction's frame and bypass the mutex,
  because they already hold it. Without this the first `await client.run(...)` inside a
  transaction would deadlock against its own lock.

The frame is compared by **identity** against the frame currently holding the lock, so a
detached continuation that outlives its transaction does not inherit its privileges: it sees
a stale frame and correctly queues. There is a test for exactly that.

### What this changes for callers

Atomicity is unchanged — that is the property being preserved. What is added is *waiting*: a
concurrent operation is delayed until the open transaction finishes rather than corrupting
it. This matches what a single pinned PostgreSQL connection gives, which is what
`PgClient.transaction` already does.

### The uncontended path deliberately does not yield

An early version awaited the mutex on every operation. That broke
`health.test.ts › a single hung check does NOT hang the aggregate`, and the failure was
worth understanding rather than papering over. `withTimeout` races work against a timer;
under `immediateTimer` the timeout branch settles after one microtask, so every extra
microtask hop makes a check lose a race it used to win. The postgres check, previously
synchronous, started reporting `critical`.

The fix was to make the uncontended path synchronous: when no transaction is open, take the
lock, run, and release without ever awaiting, returning an already-resolved promise.
`node:sqlite` is synchronous underneath, so this is both faster and *closer to the behaviour
being preserved* — the port stops inserting event-loop yields into every read. Yields now
happen only under genuine contention. The test passes again without being altered.

### Known limitation, recorded rather than hidden

Awaiting, from inside a transaction, a promise for a database operation **started outside**
it will deadlock: the outer operation waits for the lock, the transaction holds it and waits
for the outer operation. No code in this repository does that and it is a pathological shape
anywhere, but the failure mode is a hang rather than an error, so it is documented in the
adapter.

### Positive control: the tests fail when the lock is removed

The interleaving tests are only worth having if they fail without the mechanism. Both
serialisation halves were removed — reducing the adapter to the naive "just add `async`"
port — and the suite was re-run:

```
✔ transaction commits every write when fn resolves
✔ transaction rolls back every write when fn rejects
✔ a nested transaction rolls back to its savepoint without losing the outer work
✖ a write issued from outside an open transaction is not swept into its rollback
✖ an outside operation genuinely queues behind an open transaction
✖ two concurrent transactions serialise: one failing does not undo the other
✖ concurrent transactions never observe a nesting depth they did not create
ℹ tests 13 · pass 9 · fail 4
```

The first failure is the data-loss case, and it is worse than a wrong count:

```
AssertionError: Expected values to be strictly deep-equal:
+ actual - expected
+ []
- [ 'outside' ]
```

`[]` — **both** rows gone. The outsider's committed write was rolled back by a transaction it
had nothing to do with. The second failure is the sibling-savepoint bug, surfacing as
`Error: no such savepoint: mk_sp_2`. The lock was then restored and all 13 pass.

---

## 3. Floating promises

A dropped `await` does not reliably fail a test — it silently drops a write — so the three
packages were scanned for calls in statement position whose result is discarded.

**Eight genuine floating promises were found and fixed**, including three dropped writes
(`tasks.createTask(...)`, and two `client.run('UPDATE tasks SET goal = ...')` calls that
tests then asserted against) and five un-awaited `close()` calls.

They shared a root cause worth recording: the mechanical transformer used for the port had a
receiver-scan that crossed newlines, so for a call at the start of a line it walked back into
the *previous line's comment* and inserted `await` into prose — leaving the call itself
un-awaited. Symptoms like `// await Act` are the visible half; the dropped write is the half
that matters. All eight sites and the seven damaged comments were repaired.

These were passing at the time only because the uncontended fast path executes synchronously.
That is precisely why they were dangerous: the mechanism that made them invisible is the same
one that would stop working under load.

---

## 4. Verification — all four gates, verbatim

### Gate 1 — tests

```
$ node --test "packages/**/*.test.ts" "tests/**/*.test.ts" "automation/**/*.test.ts"
ℹ tests 1017
ℹ suites 0
ℹ pass 975
ℹ fail 42
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 2938.932625
```

All 42 failures are in `tests/redteam/`, which was out of scope. Per package:

| package | tests | pass | fail | baseline | note |
|---|---|---|---|---|---|
| `packages/contracts` | 9 | 9 | 0 | 9 | untouched |
| `packages/core` | 141 | 141 | 0 | 128 | **+13**, the new async-adapter tests |
| `packages/gateway` | 84 | 84 | 0 | 84 | untouched |
| `packages/reliability` | 140 | 140 | 0 | 140 | identical |
| `packages/task-service` | 71 | 71 | 0 | 71 | identical |
| `packages/telegram` | 296 | 296 | 0 | 256 | **not mine** — concurrent rate-limiting work, commit `1caa753` |
| `tests/redteam` | 240 | 198 | 42 | 240 | **out of scope, broken by this port** |
| `automation` | 36 | 36 | 0 | 36 | untouched |

The suite was 964 when this work started: 708 in scope plus 256 in `packages/telegram`. The
telegram package grew to 296 during the session under another agent, which accounts for the
964 → 1017 change alongside the 13 tests added here.

### Gate 2 — type check

```
$ "$TC/node_modules/.bin/tsc" --noEmit --typeRoots "$TC/node_modules/@types"
 111 tests/redteam/j4-approval-attacks.test.ts
  97 tests/redteam/j3-failure-injection.test.ts
  24 tests/redteam/j5-cost-and-loops.test.ts
  18 tests/redteam/j1-cross-package-contracts.test.ts
--- total errors: 250 (all in tests/redteam) ---
```

Restricted to `packages/**`, `scripts/**` and `automation/**` — everything except the
out-of-scope suite — the same compiler reports **0 errors**.

### Gate 3 — prohibited providers

```
$ node scripts/scan-prohibited-providers.ts
scanned 207 file(s), excluded 6 path(s) by policy, skipped 0
PASS: no prohibited provider references found
```

### Gate 4 — secrets

```
$ node scripts/scan-secrets.ts
secrets-scan: CLEAN (/Users/mkazi/AI Automation July/mk-ai-org) — 0 expected skip(s)
```

### Other constraints

Zero npm dependencies (no `dependencies` or `devDependencies` in `package.json`, no
`node_modules` in the repo). Erasable TypeScript only — no enums, namespaces or parameter
properties. Every file in the three packages is under 400 lines. No secret-shaped fixtures.

---

## 5. What is still red

`tests/redteam/` — 42 failing tests and 250 type errors, in four files:
`j1-cross-package-contracts.test.ts`, `j3-failure-injection.test.ts`,
`j4-approval-attacks.test.ts`, `j5-cost-and-loops.test.ts`.

Every one is the same mechanical cause: the suite calls `TaskService`, `ApprovalService`,
`DeadLetterQueue` and the reliability storage functions, which now return promises. The
runner reports it as *"generated asynchronous activity after the test ended"* — the
red-team suite is currently full of exactly the floating promises section 3 was about.

No red-team test was weakened, skipped or deleted; the suite is untouched. The remaining
work is the same transformation already applied to the other three packages and is
well-defined, but it is real work and until it is done **the repository's own gate is red**.

---

## 6. Not verified

Stated plainly, because the point of this port is not to make Postgres look closer than it is:

- **No PostgreSQL instance was involved at any point.** Nothing here was run against a real
  server, a real connection pool, or a real network.
- **`PgClient` has still never executed.** Not one line of it ran in any test. `pg` is not
  installed, was not installed, and the self-expiring `@ts-expect-error` on its absent import
  is untouched. `pg-client.ts` has no diff.
- **The DDL has still never been executed against PostgreSQL.** Blocker **B-09** is
  unaffected and remains open.
- What this port demonstrates is that the service layer's **async control flow** is correct
  against SQLite: idempotency, legal transitions, optimistic concurrency, approval binding,
  memory scoping, restart recovery and transaction rollback all pass through the async code
  paths. It demonstrates **nothing** about PostgreSQL wire behaviour — real connection
  handling, real transaction semantics under a real server, `NUMERIC` precision, or whether
  the schema applies at all.
- The Postgres half of **B-10** stays open, and is now narrowed to one concrete item: the
  synchronous `ApprovalLookup` seam described in section 1.
