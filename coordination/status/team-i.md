# Team I — Monitoring, Recovery, Backup, Restore, Update, Rollback

**Agent:** team-i (I1–I6 combined)
**Directory owned:** `packages/reliability/` (plus this status file)
**Date:** 2026-08-04
**Status:** implemented and locally verified against injected fakes — NOT verified against real infrastructure

---

## Assignment

Build the runtime reliability logic in TypeScript for MK AI Organization Phase 1:
circuit breaker, bounded retry, dead-letter queue, health checks, budget/loop guard,
durable emergency stop, self-update pipeline, rollback — all deterministic, all with
injected time, zero npm dependencies, Node stdlib only.

Team B owns the shell scripts under `infra/`. This package owns *when* those effects
may be invoked and *what* the system does when they fail. No shell script was
duplicated here; every external effect goes through an injected interface.

## What was built

| File | Lines | Purpose |
|---|---|---|
| `circuit-breaker.ts` | 281 | Pure closed→open→half_open→closed machine: rolling failure window, cooldown, half-open trial capacity, success threshold, timeout-counts-as-failure |
| `retry.ts` | 258 | Bounded retry: exponential backoff + injected jitter, attempt cap, total-deadline cap, failure classifier (auth/validation/policy/fatal never retried) |
| `dead-letter.ts` | 264 | DLQ over `SqlClient`, idempotent on `EventEnvelope.idempotency_key`; enqueue / list / requeue / quarantine, auto-quarantine past the requeue limit |
| `health.ts` | 270 | postgres + litellm + n8n + openclaw + task-service + disk/RAM/queue-depth, parallel with per-check timeout, named WARN/CRITICAL thresholds, emits `health.check` |
| `budget-guard.ts` | 250 | Every `BUDGET` limit; monthly hard stop **blocks**, premium refused by default, read-only always allowed; loop detection quarantines runaway tasks |
| `emergency-stop.ts` | 289 | Durable stop flag in the database; refuses intake, marks risky in-flight work for safe cancellation, keeps `/status` readable, controlled resume |
| `supervisor.ts` | 151 | Bounded restart (cap 3) with backoff, then escalation via `incident.opened` / `incident.closed` |
| `update-pipeline.ts` | 299 | detect → notes → snapshot → staging → 3 gates in parallel → compare → **operator promotion** → production → monitor → auto-rollback. Floating tags rejected |
| `rollback.ts` | 248 | Image / config / database rollback with an explicit data-loss boundary; database rollback refused without operator acknowledgement; post-rollback health verification |
| `backup-verify.ts` | 253 | Backup freshness, checksum shape, truncation ratio, restore-drill overdue detection; emits `backup.completed` / `restore.tested` |
| `timing.ts` | 87 | Injectable `Clock` + `TimerFactory`, `withTimeout`, `TimeoutError` |
| `event.ts` | 50 | `EventEnvelope` construction for reliability emissions |
| `sqlite-client.ts` | 71 | `SqlClient` adapter over `node:sqlite` for local dev + durability tests |
| `fakes.ts` | 108 | `manualClock`, `recordingTimer`, `immediateTimer`, `neverTimer`, scripted fns |
| `index.ts` | 20 | Public barrel for other teams |
| 10 × `*.test.ts` | 2 396 | 123 deterministic tests, no real sleeps |

**Contracts consumed (read-only, unmodified):** `events.ts` (EventEnvelope, EVENT_TYPES),
`budget.ts` (BUDGET, BudgetState, BudgetVerdict), `task.ts` (TaskState), `sql.ts`
(SqlClient, SERVICE_PORTS).

## Key design decisions

1. **Time is always injected.** No component reads `Date.now()` directly and no test
   sleeps. Timeout paths are proven with an `immediateTimer`; backoff sequences are
   asserted from a `recordingTimer` that advances a manual clock.
2. **Reliability emits envelopes, it does not write audit rows.** Persisting and
   publishing stays single-owner in core/task-service.
3. **A database rollback is never described as free.** `describeDataLossWindow`
   states the exact discard window and refuses to execute without explicit operator
   acknowledgement; `forward_fix` is the non-lossy default.
4. **Staging green is necessary, never sufficient.** Production deploy requires an
   operator promotion decision; a denied promotion never touches production.
5. **Floating tags are rejected before any effect runs** — proven by asserting the
   snapshot and deploy call counts are still zero.

## Verification performed

Command: `cd "/Users/mkazi/AI Automation July/mk-ai-org" && node --test "packages/reliability/**/*.test.ts"`
Exit code: `0`

### VERBATIM final test output

```
✔ no manifest at all is reported as missing (64.494875ms)
✔ a fresh backup with a recent successful drill is ok (55.315875ms)
✔ an untested backup is NOT treated as a working backup (1.765417ms)
✔ a failed restore drill does not count as tested (1.304ms)
✔ an overdue restore drill is reported as untested (1.472208ms)
✔ a backup older than the freshness limit is stale (0.933416ms)
✔ an implausibly small dump is suspect (0.548541ms)
✔ a malformed checksum is suspect (0.44725ms)
✔ a silently truncated backup is caught by the size-ratio floor (1.211084ms)
✔ a modest size decrease is accepted (3.68875ms)
✔ backup.completed and restore.tested events match the frozen contract (0.791292ms)
✔ re-recording the same manifest id upserts instead of duplicating (0.821583ms)
✔ verdicts are per target (2.326875ms)
✔ an ordinary routine task inside every limit is allowed (3.794166ms)
✔ the MONTHLY hard stop BLOCKS rather than warns (2.195875ms)
✔ a job that would cross the hard stop is blocked before it runs (0.299917ms)
✔ the hard stop still permits read-only status reads (0.202709ms)
✔ emergency stop blocks new spending work (0.262125ms)
✔ premium is refused by default and allowed only when explicitly enabled (0.186916ms)
✔ iteration, execution-time and context caps each block (3.322833ms)
✔ concurrent expensive job cap blocks a second heavy job but not a routine one (0.307917ms)
✔ per-task target overruns warn rather than block (7.372125ms)
✔ monthly and daily warning thresholds warn (1.279667ms)
✔ blocking conditions are evaluated before warning conditions (0.236125ms)
✔ verdicts are frozen (5.510625ms)
✔ a runaway loop repeating the same failing action is quarantined, not retried (1.115958ms)
✔ different failing actions are not a loop (0.153917ms)
✔ a success breaks the failure streak (0.270166ms)
✔ exceeding the iteration cap quarantines even without repeats (0.264916ms)
✔ recordAction is immutable and bounds its history (0.218333ms)
✔ fingerprints are stable across key ordering but differ on values (0.226417ms)
✔ starts closed and admits calls (1.652083ms)
✔ opens exactly at the failure threshold (0.402833ms)
✔ failures outside the rolling window do not accumulate (0.956917ms)
✔ rejects fast while open WITHOUT calling downstream (2.042917ms)
✔ transitions to half_open after the cooldown elapses (0.622042ms)
✔ one failure in half_open re-opens and restarts the cooldown (0.278958ms)
✔ half_open rejects a second concurrent trial beyond capacity (0.1995ms)
✔ N successes in half_open close the breaker (0.182083ms)
✔ a timed-out call counts as a failure and can open the breaker (0.584916ms)
✔ a success in closed state prunes aged failures and keeps the breaker closed (0.276375ms)
✔ trip() forces open and reset() returns to a clean closed state (0.226708ms)
✔ snapshots are frozen so callers cannot mutate breaker state (0.195209ms)
✔ enqueue stores the full payload, attempt count and reason (7.583916ms)
✔ is idempotent on idempotency_key: a replayed failure creates no duplicate (1.496125ms)
✔ a burst of ten identical replays still yields one dead letter (1.990208ms)
✔ distinct idempotency keys create distinct dead letters (1.370166ms)
✔ requeue path: requeue twice, then the third attempt quarantines (1.3815ms)
✔ a quarantined letter cannot be requeued again (1.043375ms)
✔ explicit quarantine records the operator reason (0.755167ms)
✔ missing ids are reported, not thrown (122.151917ms)
✔ list filters by status and honours the limit (11.739125ms)
✔ dead letters survive a database reopen (6.136167ms)
✔ intake is open before any stop is engaged (59.153875ms)
✔ only risky, still-cancellable in-flight work is marked (0.212959ms)
✔ stop refuses new intake, still serves reads, and marks risky work (24.293041ms)
✔ emergency.stop event matches the frozen envelope contract (0.740916ms)
✔ engaging twice is safe and reports already_stopped (0.813125ms)
✔ resume restores intake, releases marks and emits emergency.resume (1.848125ms)
✔ resume on an already-running system reports resumed=false (1.106ms)
✔ FULL CYCLE: stop -> process restart -> status readable -> resume (9.258084ms)
✔ provider outage: retry, breaker opens, dead letter, then recovery (10.984916ms)
✔ duplicate event delivery causes exactly one side effect (1.918125ms)
✔ a critical component escalates when bounded restarts do not fix it (2.237292ms)
✔ a stopped system refuses spending work but still answers status (1.425917ms)
✔ threshold classification uses the named constants (1.017375ms)
✔ aggregate is critical-dominant then degraded-dominant (0.193334ms)
✔ all components healthy yields an overall healthy report (35.72075ms)
✔ HTTP checks target the ports from the frozen SERVICE_PORTS contract (1.469875ms)
✔ a single hung check does NOT hang the aggregate (4.742208ms)
✔ a hung host-metrics reader marks all three host components critical (1.480667ms)
✔ a non-2xx HTTP response is critical and carries the status code (1.067125ms)
✔ a throwing check becomes critical rather than rejecting the report (0.867ms)
✔ a slow-but-successful response is degraded, not critical (2.160041ms)
✔ host thresholds drive degraded and critical states (2.502375ms)
✔ postgres check fails closed when no SqlClient is supplied (1.009792ms)
✔ postgres check passes against a real SELECT 1 (0.678041ms)
✔ health.check event matches the frozen envelope contract (0.721791ms)
✔ reports are frozen (0.798417ms)
✔ succeeds on the 3rd attempt (6.630458ms)
✔ backoff delays follow the expected exponential sequence (2.125167ms)
✔ gives up at the attempt cap (0.544541ms)
✔ respects the total deadline even when attempts remain (2.039042ms)
✔ never retries a non-retryable class (0.812042ms)
✔ classifier recognises auth, validation and policy failures without annotation (1.112625ms)
✔ timeouts and rate limits ARE retryable (0.7005ms)
✔ a timeout is retried and can still succeed (1.395542ms)
✔ backoff is capped by max_delay_ms (0.486333ms)
✔ jitter stays inside +/- jitter_ratio and is centred on the base delay (1.083458ms)
✔ jitter is actually applied to the waits the timer sees (0.79525ms)
✔ outcome delays array is frozen (0.48125ms)
✔ image + config rollback is described as non-lossy (1.409958ms)
✔ a database point-in-time restore states the real data-loss window (0.247667ms)
✔ an unbounded loss window is reported as UNKNOWN, never as zero (0.140375ms)
✔ forward_fix is described as non-lossy but still needing review (0.133292ms)
✔ image and config rollback completes and verifies health (1.908917ms)
✔ a database rollback is REFUSED without an explicit operator acknowledgement (8.70375ms)
✔ an acknowledged database restore proceeds and carries the loss statement (0.846625ms)
✔ forward_fix runs the migration and never touches a backup (0.458ms)
✔ post-rollback health failure is reported and opens an incident (4.870042ms)
✔ a throwing health probe is treated as unverified, not as healthy (1.437584ms)
✔ a failing rollback step aborts the remaining scopes (1.450333ms)
✔ incomplete plans are refused rather than half-applied (0.351916ms)
✔ outcomes are frozen (0.789833ms)
✔ a healthy component is never restarted (1.433667ms)
✔ component crash -> bounded restart -> recovery on the 2nd attempt (2.313708ms)
✔ component crash -> restarts exhausted -> ESCALATION via incident.opened (0.319167ms)
✔ restart backoff follows the configured sequence and never sleeps for real (0.223792ms)
✔ a restart that throws still escalates rather than looping forever (0.293834ms)
✔ outcomes are frozen (0.492292ms)
✔ isPinnedVersion accepts digests and semver, rejects every floating tag (3.367416ms)
✔ imageRefIsPinned rejects untagged and floating image references (0.222167ms)
✔ a floating-tag update is REJECTED before any snapshot or deploy happens (1.334667ms)
✔ a floating image ref with a pinned version is still rejected (0.252583ms)
✔ validateProposal rejects a no-op upgrade (0.144083ms)
✔ happy path walks every stage in order and completes (0.437792ms)
✔ the three staging gates run in parallel, not sequentially (0.484917ms)
✔ a failed security gate refuses production and never asks for promotion (0.229417ms)
✔ all gates green is NOT enough: production requires operator promotion (0.22925ms)
✔ AUTO-ROLLBACK fires when the post-deploy health check fails (0.502667ms)
✔ a failed production deploy also auto-rolls back (0.281167ms)
✔ a failed staging deploy stops the pipeline and leaves production alone (0.180625ms)
✔ runs are frozen (0.524583ms)
ℹ tests 123
ℹ suites 0
ℹ pass 123
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 531.602458
```

### Additional gate checks actually run

```
$ node scripts/scan-prohibited-providers.ts
scanned 121 file(s), excluded 5 path(s) by policy, skipped 0
PASS: no prohibited provider references found

$ node scripts/scan-secrets.ts | grep "packages/reliability"
(no output — zero secrets findings in packages/reliability)
```

Note: `scan-secrets.ts` reports 9 findings repo-wide, all in
`packages/telegram/formatter.test.ts` and `tests/scripts/scan-secrets.test.ts`
(other teams' fixtures). None are in `packages/reliability/`. Not my files; not touched.

Constraint checks:
- All source files under 400 lines (largest: `update-pipeline.ts` at 299).
- No `enum`, `namespace`, decorators or parameter properties (grep-verified clean).
- All relative imports carry the `.ts` extension (grep-verified clean).
- Zero npm dependencies; no `node_modules` exists. Only `node:test`,
  `node:assert/strict`, `node:crypto`, `node:sqlite`, `node:fs`, `node:os`, `node:path`.

### Failure-injection scenarios proven (`failure-injection.test.ts`)

| Scenario | Proof |
|---|---|
| Provider outage → breaker opens → recovery | 3 failures trip the breaker; provider call count stays at 3 across the next task (open breaker shielded it); after cooldown one good call closes it |
| Duplicate event → no duplicate side effect | 5 redeliveries of one `idempotency_key` → 1 dead letter, all 5 resolve to the same row id |
| Component crash → bounded restart → escalation | health reports n8n critical → exactly 3 restarts → `incident.opened` with `stop_reason: attempts_exhausted` |
| Timeout handling | hung dependency times out per-check; aggregate still resolves and other components report normally |
| Restart recovery of durable flags | stop engaged → database closed → reopened in a fresh client → still stopped, intake still refused, `/status` still readable → resume → durable across a second reopen |
| Emergency stop + budget agree | both gates block spend and both allow read-only status |

## Not verified — explicit honesty section

The following were **NOT** done. Every reliability behaviour above is verified only
against injected fakes and an in-process SQLite database.

- **No real container was ever restarted.** `supervisor.ts` never shells out; the
  restart is an injected `restart()` function that a test fake counts. No Docker,
  Coolify or systemd interaction occurred.
- **No real provider outage was observed.** The "provider outage" scenario is a local
  async function that throws. No network request was made to any model provider, and
  no provider credentials exist in this environment.
- **No real health endpoint was contacted.** Every HTTP check went through an injected
  fetch-like fake. postgres, litellm, n8n, openclaw and task-service were never
  running during these tests. Ports come from the frozen `SERVICE_PORTS` contract and
  are asserted as URL strings only.
- **No real host metrics were read.** Disk %, RAM % and queue depth came from a fake.
  No `df`, `free` or queue inspection was performed.
- **No real backup of production data was taken, and no real restore was performed.**
  `backup-verify.ts` only reasons over manifest rows that a caller inserts. A
  `restore.tested` event is produced only when a caller reports a drill; this module
  never infers one. No `pg_dump`, no object storage, no restore into a scratch database.
- **No real update or rollback was deployed.** The pipeline and rollback were driven
  entirely by fakes. No image was pulled, no config applied, no staging or production
  environment exists, no database was restored.
- **Postgres was never used.** Durability is proven against `node:sqlite` through the
  frozen `SqlClient` interface. The production Postgres adapter is core's, and this
  code has not been executed against it.
- **No incident was actually opened anywhere.** `incident.opened` / `incident.closed` /
  `emergency.stop` / `emergency.resume` are returned as `EventEnvelope` values for a
  caller to persist and publish. Nothing was sent to Telegram or written to an audit table.
- **No load, soak or chaos testing.** Concurrency is proven by a deterministic
  3-way barrier, not by sustained parallel load.

## Remaining risks

1. `withTimeout` bounds how long a caller waits, not how long the underlying operation
   runs. A hung `fetch` still holds its socket until the runtime gives up. An
   `AbortSignal` should be threaded through the fetch-like interface in Phase 2.
2. The breaker is per-process. Multiple task-service replicas would each keep their own
   state, so the effective failure threshold multiplies by the replica count. Fine at
   Phase 1's single-instance scale; needs shared state before scaling out.
3. Dead-letter idempotency relies on callers supplying a genuinely stable
   `idempotency_key`. A caller that derives the key from a timestamp defeats it.
4. `budget-guard.ts` is a pure decision function. It is only as good as the
   `BudgetState` the caller passes in; the spend-accounting writer is core's.
5. Loop detection compares action fingerprints. A task that varies one irrelevant
   argument each attempt will not fingerprint-match and will only be caught by the
   iteration cap.

## Blockers

None for Team I's own scope. Downstream integration needs, from other owners:
- core / task-service must call `admitIntake` before accepting work and `evaluateBudget`
  before spending, and must persist the returned envelopes.
- Team B's backup script must write a manifest row (`recordBackup`) and its restore drill
  must call `recordRestoreDrill`, or `verifyBackupPosture` will correctly report `untested`.
- The Postgres `SqlClient` adapter must exist before any of this runs in production.

## Rollback of this work

Additive only: delete `packages/reliability/` and this file. No shared file, no
contract, no other team's directory was modified. `git status` shows no tracked file
changed by Team I.

## Handoff / next action

Wire `admitIntake` + `evaluateBudget` into the task intake path in core, and have
Team B's backup and restore scripts record manifests and drills. Then re-verify
`verifyBackupPosture` against real manifests.
