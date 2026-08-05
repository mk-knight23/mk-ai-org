# Team I — Monitoring, Recovery, Backup, Restore, Update, Rollback

**Agent:** team-i (I1–I6 combined)
**Directory owned:** `packages/reliability/` (plus this status file)
**Date:** 2026-08-04, revised 2026-08-05 (blocker B-18, then the error-type audit)
**Status:** implemented and locally verified against injected fakes — NOT verified against real infrastructure
**Open blockers owned by Team I:** none. B-18 is CLOSED (see below).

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
| `retry.ts` | 242 | Bounded retry: exponential backoff + injected jitter, attempt cap, total-deadline cap, failure classifier (auth/validation/policy/fatal never retried) |
| `dead-letter.ts` | 264 | DLQ over `SqlClient`, idempotent on `EventEnvelope.idempotency_key`; enqueue / list / requeue / quarantine, auto-quarantine past the requeue limit |
| `health.ts` | 298 | postgres + litellm + n8n + openclaw + task-service + disk/RAM/queue-depth, parallel with per-check timeout, named WARN/CRITICAL thresholds, emits `health.check` |
| `health-endpoints.ts` | 138 | **B-18 fix.** One base URL per HTTP component: validation, env resolution, explicit loopback helper. No shared host, no silent default |
| `budget-guard.ts` | 250 | Every `BUDGET` limit; monthly hard stop **blocks**, premium refused by default, read-only always allowed; loop detection quarantines runaway tasks |
| `emergency-stop.ts` | 289 | Durable stop flag in the database; refuses intake, marks risky in-flight work for safe cancellation, keeps `/status` readable, controlled resume |
| `supervisor.ts` | 151 | Bounded restart (cap 3) with backoff, then escalation via `incident.opened` / `incident.closed` |
| `update-pipeline.ts` | 299 | detect → notes → snapshot → staging → 3 gates in parallel → compare → **operator promotion** → production → monitor → auto-rollback. Floating tags rejected |
| `rollback.ts` | 248 | Image / config / database rollback with an explicit data-loss boundary; database rollback refused without operator acknowledgement; post-rollback health verification |
| `backup-verify.ts` | 253 | Backup freshness, checksum shape, truncation ratio, restore-drill overdue detection; emits `backup.completed` / `restore.tested` |
| `timing.ts` | 87 | Injectable `Clock` + `TimerFactory`, `withTimeout`, `TimeoutError` (now has its own `timing.test.ts`) |
| `event.ts` | 50 | `EventEnvelope` construction for reliability emissions |
| `sqlite-client.ts` | 71 | `SqlClient` adapter over `node:sqlite` for local dev + durability tests |
| `fakes.ts` | 108 | `manualClock`, `recordingTimer`, `immediateTimer`, `neverTimer`, scripted fns |
| `index.ts` | 20 | Public barrel for other teams |
| 13 × `*.test.ts` | 2 993 | 140 deterministic tests, no real sleeps |

**Contracts consumed (read-only, unmodified):** `events.ts` (EventEnvelope, EVENT_TYPES),
`budget.ts` (BUDGET, BudgetState, BudgetVerdict), `task.ts` (TaskState), `sql.ts`
(SqlClient, SERVICE_PORTS).

## Blocker B-18 — CLOSED

**Reported by:** the Task Service engineer, while wiring `/health` into the deployed topology.
**Defect:** `runHealthChecks` took ONE `host` for every component and glued it to a port from
`SERVICE_PORTS`. That is only correct on a single machine. Inside Docker Compose the litellm,
n8n and openclaw probes all resolved to `127.0.0.1` *inside the task-service container*, so
every remote component reported `critical` while being perfectly healthy. An always-red health
check makes a real outage indistinguishable from the normal state, and an always-red check
gets ignored.

### The new shape

`HealthDeps.host?: string` is **gone**. It is replaced by a required
`HealthDeps.endpoints: HealthEndpoints` — one base URL per HTTP component:

```ts
type HttpComponentName = 'litellm' | 'n8n' | 'openclaw' | 'task-service';
type HealthEndpoints = Readonly<Record<HttpComponentName, string | undefined>>;
```

Every key is required so a component cannot be omitted by accident; the *value* may be
undefined, and an undefined value is reported, never skipped.

| Component | Endpoint source | Probe path |
|---|---|---|
| postgres | the injected `SqlClient` (caller builds it from `DATABASE_URL`) — never shared the old `host` field | `SELECT 1` |
| litellm | `LITELLM_BASE_URL` | `/health/liveliness` |
| n8n | `N8N_BASE_URL` | `/healthz` |
| openclaw | `OPENCLAW_BASE_URL` | `/health` |
| task-service | `TASK_SERVICE_BASE_URL` | `/health` |
| disk / ram / queue-depth | host-level, unchanged | injected metric reader |

No environment variable was invented: all four names are declared in the committed
`.env.example`, and a test asserts that by reading the template.

Two helpers, both explicit opt-ins:
- `resolveHealthEndpoints(env)` — reads the four names out of an environment map. A missing
  name stays `undefined`; nothing is substituted.
- `loopbackEndpoints(hostname = '127.0.0.1')` — the all-on-one-box default, with every port
  taken from the frozen `SERVICE_PORTS` contract rather than written out. `runHealthChecks`
  never reaches for this on its own; an implicit loopback default is exactly what made B-18
  invisible.

`HTTP_TARGETS` no longer carries a `port`. The port lives in the component's base URL, and
two sources of truth for "where is this component" is what produced the defect.

### Fail-loud rules

A missing or malformed base URL makes **that component** report `critical` with a reason that
names the environment variable — it is not skipped, and it is not probed on a fallback host.
Refused: unset, empty/whitespace, unparseable, a non-`http(s)` scheme (which catches the very
common `openclaw:8787` host-and-port-without-scheme mistake), and a URL with embedded
credentials. The reason string names the *variable*, never the configured value: that string
ends up inside a persisted, forwarded `health.check` event.

### LiteLLM's billable endpoint

The litellm probe uses `/health/liveliness`, and `health.ts` now carries a comment saying why.
Team B established from LiteLLM's documentation that `/health/liveliness` and
`/health/readiness` are unauthenticated and free, while bare `/health` requires a master key
**and fires a live call against every configured model**. A scheduled probe on bare `/health`
would spend real money and real rate limit on every poll. A test asserts the path is
`/health/liveliness` and is not `/health`.

### Tests added (11)

Regression guard for B-18: with four *different* component URLs — different hostnames and
ports deliberately not the `SERVICE_PORTS` values, one with a path prefix — the injected
fetch-like fake is asserted to have received each component's own URL, and no probe touched
loopback. A second test breaks only openclaw's host and asserts only openclaw goes critical,
which the old shared-host shape could not have expressed at all. The rest cover: missing URL,
empty/whitespace URL, unparseable URL, wrong scheme, embedded credentials, no endpoints at all
(all four critical, zero probes attempted, host and postgres checks unaffected), trailing-slash
normalisation, `loopbackEndpoints` deriving ports from `SERVICE_PORTS`, `resolveHealthEndpoints`
reading exactly the names declared in `.env.example`, and the litellm path guard.

### Positive controls — proof the new tests can fail

A test that cannot fail is not verification. Before trusting any of the assertions above, the
two health suites (`health.test.ts` + `health-endpoints.test.ts`, 25 tests) were run against
two deliberately broken builds of `health.ts`:

| Control | Patch applied to `checkHttp` / `runHealthChecks` | Result |
|---|---|---|
| 1 — the original defect | ignore `deps.endpoints`; probe `http://127.0.0.1:${SERVICE_PORTS[name]}` | **5 failed, 20 passed** — both B-18 routing tests plus the three configuration-fault tests |
| 2 — silent omission | drop any component whose endpoint does not resolve, instead of reporting it | **3 failed, 22 passed** — the three configuration-fault tests |

Named failures under control 1: `B-18: each component is probed with ITS OWN base URL, not one
shared host`, `B-18: a per-host failure is attributed to the component that owns that host`,
`a missing URL makes that component critical and names the missing env var`, `a malformed URL
is critical and names the env var, and is never probed`, `with NO endpoints at all every HTTP
component is critical and nothing is probed`.

Both patches were reverted and the suite re-run green before the runs recorded below. Every
pre-existing health test was kept as-is; none was weakened. The two fixtures in this package
that construct `HealthDeps` (`health.test.ts`, `failure-injection.test.ts`) gained
`endpoints: loopbackEndpoints()` — a fixture addition, not an assertion change.

## Error-type coverage audit — outcome

Raised by the Program Director after a repo-wide type-check pass: `RetryExhaustedError` in
`retry.ts` had **no test coverage at all**, and its `cause` property had just changed
(it needed an `override` modifier, since it narrowed the optional `Error.cause` to a value the
class always set), verified only by a manual smoke test.

### What the audit found, before writing anything

`grep -rn RetryExhaustedError packages/ tests/` returned only its own declaration. **Nothing
constructed it.** `runWithRetry` returns a `RetryOutcome` and every caller — including
`supervisor.ts`, the only in-repo consumer — inspects `outcome.ok`. The description of the
class as "the public throw-path of the retry module" did not match the code; it was exported
but unreachable. Team I reported that rather than writing six tests against a description of
the world, and asked for a decision instead of inventing an `unwrapOrThrow` API.

### Decision: DELETED (Program Director, 2026-08-05)

`RetryExhaustedError` and its export are removed from `retry.ts`. No throwing helper was
added. Recorded reasoning:

- The result-type (`RetryOutcome`) is the module's established idiom and is used consistently.
- A throwing helper would introduce a **second** error-handling idiom for the same operation,
  so every future caller would face a choice with no principle behind it, and the two paths
  would drift.
- Nothing has ever wanted the throwing form in the entire build.
- Monorepo, no external consumers — there is no compatibility argument for keeping it.
- Dead exported code is worse than absent code: it looks like an intended API, so someone
  eventually adopts it, and then the second idiom becomes load-bearing.

### Why the test count went DOWN — 145 to 140

This is a **correct reduction, not lost coverage.** Read it as such.

| Change | Δ |
|---|---|
| Six `RetryExhaustedError` tests deleted along with the class they covered | −6 |
| One new supervisor test (`a restart failing with a NON-retryable class is not retried`) | +1 |
| **Net** | **−5** |

The six deleted tests were written, passed, and were validated against five positive controls
before the delete decision — they were good tests of code that no longer exists. Keeping them
would have required keeping the class alive, which is exactly the outcome the decision
rejects. `retry.ts` went 259 → 242 lines; `retry.test.ts` went 377 → 212.

**The five `TimeoutError` tests in `timing.test.ts` are kept.** That type is genuinely used,
and the finding they encode is a real result: `isTimeoutError` is stricter than the
`{ name: 'TimeoutError' }` shape-match that `circuit-breaker.test.ts` relies on, so a
look-alike `Error` would satisfy that assertion and be correctly rejected by the guard.

### RestartFailedError — pinned behaviourally, still not exported

`RestartFailedError` (`supervisor.ts`) is module-private and was not exported to make it
testable: changing the public surface to suit a test is backwards. Its
`failure_class = 'retryable'` field is what makes `defaultClassify` treat a failed restart as
retryable, and therefore what makes bounded restart work at all. Two probes established what
was actually covered before anything was added:

| Probe | Patch to `supervisor.ts` | Result |
|---|---|---|
| 1 | delete the `failure_class` field entirely | **0 tests failed** |
| 2 | change the field to a non-retryable class (`'fatal'`) | **3 tests failed** |

Probe 1 is the interesting one, and it is worth recording honestly: **the field cannot be
pinned against deletion by any behavioural test.** With the field gone, `defaultClassify`
falls back to message heuristics, and `"<component> still unhealthy after restart attempt N"`
contains no non-retryable trigger word, so it classifies as `retryable` anyway — identical
behaviour. The field is defensive documentation that happens to agree with the classifier
default. It is still worth keeping (it survives a future change to the classifier's default or
to the message), but no test can distinguish its presence from its absence, and Team I did not
manufacture one that pretends to.

Probe 2 shows a **wrong** class is already caught by three existing tests. So:

- *"A restart which throws is retried up to the bound and then escalates"* — **already
  covered, genuinely rather than incidentally**, as probe 2 demonstrates. Changed nothing.
- *"A restart failing with a non-retryable class is not retried"* — **was not covered at
  all.** Every existing restart-failure test threw something the classifier calls retryable,
  so the other branch had never executed. One test added: an orchestrator auth rejection is
  attempted exactly once, sleeps no backoff, is never probed, and still escalates with
  `stop_reason: "non_retryable"` and a reason that does not imply the cap was reached.
  Retrying an auth refusal cannot help; it burns the restart budget and delays the escalation
  the operator actually needs.

### Positive controls — proof the surviving tests can fail

| Control | Patch | Result |
|---|---|---|
| D | `TimeoutError` never assigns `this.label` | **2 failed, 3 passed** |
| E | `isTimeoutError` downgraded to a `name === 'TimeoutError'` check | **1 failed, 4 passed** |
| F | `isRetryable` returns true for every class | **1 failed, 6 passed** — the new supervisor test |
| G | `RestartFailedError` classified `'fatal'` | **3 failed, 4 passed** — bounded restart breaks |

(Controls A–C validated the six `RetryExhaustedError` tests before they were deleted with the
class; they are recorded in the previous revision of this file.) All patches were reverted and
every touched source file confirmed byte-identical to the verified build via `diff -q` before
the runs below.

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
6. **Configuration absence is a finding, not a default.** A component with no usable base
   URL reports critical and names the variable. Falling back to loopback, or dropping the
   component from the report, are both ways for a dependency to vanish while looking fine.

## Verification performed

Every block below is pasted from a captured run on 2026-08-05. Counts are not hand-written.

### 1. Team I package — `node --test "packages/reliability/**/*.test.ts"`

Exit code: `0` — 140/140 passing. History: 123 before B-18 → 134 after B-18 (+11) →
145 with the error-coverage work (+11) → 140 after the `RetryExhaustedError` deletion
(−6) and the new supervisor test (+1). The drop is explained above and is intentional.

#### VERBATIM output

```
✔ no manifest at all is reported as missing (3.571875ms)
✔ a fresh backup with a recent successful drill is ok (20.347ms)
✔ an untested backup is NOT treated as a working backup (0.881209ms)
✔ a failed restore drill does not count as tested (0.737708ms)
✔ an overdue restore drill is reported as untested (1.127958ms)
✔ a backup older than the freshness limit is stale (0.7785ms)
✔ an implausibly small dump is suspect (0.588125ms)
✔ a malformed checksum is suspect (0.600666ms)
✔ a silently truncated backup is caught by the size-ratio floor (0.681333ms)
✔ a modest size decrease is accepted (0.792625ms)
✔ backup.completed and restore.tested events match the frozen contract (0.590417ms)
✔ re-recording the same manifest id upserts instead of duplicating (2.119542ms)
✔ verdicts are per target (17.15225ms)
✔ an ordinary routine task inside every limit is allowed (2.2325ms)
✔ the MONTHLY hard stop BLOCKS rather than warns (0.270125ms)
✔ a job that would cross the hard stop is blocked before it runs (2.039417ms)
✔ the hard stop still permits read-only status reads (0.273291ms)
✔ emergency stop blocks new spending work (0.172042ms)
✔ premium is refused by default and allowed only when explicitly enabled (0.171542ms)
✔ iteration, execution-time and context caps each block (0.239708ms)
✔ concurrent expensive job cap blocks a second heavy job but not a routine one (0.381667ms)
✔ per-task target overruns warn rather than block (0.458084ms)
✔ monthly and daily warning thresholds warn (0.421833ms)
✔ blocking conditions are evaluated before warning conditions (0.178083ms)
✔ verdicts are frozen (11.645625ms)
✔ a runaway loop repeating the same failing action is quarantined, not retried (17.13525ms)
✔ different failing actions are not a loop (0.203375ms)
✔ a success breaks the failure streak (0.205333ms)
✔ exceeding the iteration cap quarantines even without repeats (0.340167ms)
✔ recordAction is immutable and bounds its history (0.19425ms)
✔ fingerprints are stable across key ordering but differ on values (0.415458ms)
✔ starts closed and admits calls (0.992584ms)
✔ opens exactly at the failure threshold (0.262875ms)
✔ failures outside the rolling window do not accumulate (11.977666ms)
✔ rejects fast while open WITHOUT calling downstream (3.414125ms)
✔ transitions to half_open after the cooldown elapses (0.722333ms)
✔ one failure in half_open re-opens and restarts the cooldown (0.298041ms)
✔ half_open rejects a second concurrent trial beyond capacity (0.188041ms)
✔ N successes in half_open close the breaker (0.273459ms)
✔ a timed-out call counts as a failure and can open the breaker (0.724083ms)
✔ a success in closed state prunes aged failures and keeps the breaker closed (0.354417ms)
✔ trip() forces open and reset() returns to a clean closed state (0.224583ms)
✔ snapshots are frozen so callers cannot mutate breaker state (0.438958ms)
✔ enqueue stores the full payload, attempt count and reason (11.989833ms)
✔ is idempotent on idempotency_key: a replayed failure creates no duplicate (1.131875ms)
✔ a burst of ten identical replays still yields one dead letter (1.854625ms)
✔ distinct idempotency keys create distinct dead letters (0.887292ms)
✔ requeue path: requeue twice, then the third attempt quarantines (1.044667ms)
✔ a quarantined letter cannot be requeued again (17.598625ms)
✔ explicit quarantine records the operator reason (1.764458ms)
✔ missing ids are reported, not thrown (2.577333ms)
✔ list filters by status and honours the limit (3.801166ms)
✔ dead letters survive a database reopen (7.601ms)
✔ intake is open before any stop is engaged (3.514959ms)
✔ only risky, still-cancellable in-flight work is marked (0.305791ms)
✔ stop refuses new intake, still serves reads, and marks risky work (8.210083ms)
✔ emergency.stop event matches the frozen envelope contract (0.90275ms)
✔ engaging twice is safe and reports already_stopped (1.00975ms)
✔ resume restores intake, releases marks and emits emergency.resume (1.625709ms)
✔ resume on an already-running system reports resumed=false (0.744833ms)
✔ FULL CYCLE: stop -> process restart -> status readable -> resume (11.932709ms)
✔ provider outage: retry, breaker opens, dead letter, then recovery (8.771333ms)
✔ duplicate event delivery causes exactly one side effect (1.368125ms)
✔ a critical component escalates when bounded restarts do not fix it (2.431166ms)
✔ a stopped system refuses spending work but still answers status (3.520917ms)
✔ B-18: each component is probed with ITS OWN base URL, not one shared host (9.8465ms)
✔ B-18: a per-host failure is attributed to the component that owns that host (1.207041ms)
✔ a missing URL makes that component critical and names the missing env var (1.63475ms)
✔ an empty or whitespace-only URL is treated as missing, not as a valid base (0.2645ms)
✔ a malformed URL is critical and names the env var, and is never probed (1.14575ms)
✔ a non-http scheme and an embedded credential are both refused (0.4535ms)
✔ with NO endpoints at all every HTTP component is critical and nothing is probed (1.490583ms)
✔ a trailing slash on the base URL does not double the separator (0.259833ms)
✔ loopbackEndpoints derives every port from the frozen SERVICE_PORTS contract (0.211125ms)
✔ resolveHealthEndpoints reads exactly the env names declared in .env.example (1.214875ms)
✔ the litellm probe never uses the billable bare /health path (0.316708ms)
✔ threshold classification uses the named constants (12.992292ms)
✔ aggregate is critical-dominant then degraded-dominant (1.938625ms)
✔ all components healthy yields an overall healthy report (9.924875ms)
✔ HTTP checks target the ports from the frozen SERVICE_PORTS contract (0.829917ms)
✔ a single hung check does NOT hang the aggregate (1.150167ms)
✔ a hung host-metrics reader marks all three host components critical (1.266167ms)
✔ a non-2xx HTTP response is critical and carries the status code (0.604166ms)
✔ a throwing check becomes critical rather than rejecting the report (0.469709ms)
✔ a slow-but-successful response is degraded, not critical (0.472291ms)
✔ host thresholds drive degraded and critical states (0.7965ms)
✔ postgres check fails closed when no SqlClient is supplied (0.267125ms)
✔ postgres check passes against a real SELECT 1 (0.367584ms)
✔ health.check event matches the frozen envelope contract (0.483583ms)
✔ reports are frozen (1.107ms)
✔ succeeds on the 3rd attempt (13.144416ms)
✔ backoff delays follow the expected exponential sequence (0.376833ms)
✔ gives up at the attempt cap (0.368083ms)
✔ respects the total deadline even when attempts remain (0.33175ms)
✔ never retries a non-retryable class (0.337125ms)
✔ classifier recognises auth, validation and policy failures without annotation (0.23375ms)
✔ timeouts and rate limits ARE retryable (0.316042ms)
✔ a timeout is retried and can still succeed (0.501958ms)
✔ backoff is capped by max_delay_ms (0.477625ms)
✔ jitter stays inside +/- jitter_ratio and is centred on the base delay (0.334625ms)
✔ jitter is actually applied to the waits the timer sees (0.569667ms)
✔ outcome delays array is frozen (0.521083ms)
✔ image + config rollback is described as non-lossy (1.08175ms)
✔ a database point-in-time restore states the real data-loss window (0.182958ms)
✔ an unbounded loss window is reported as UNKNOWN, never as zero (0.131084ms)
✔ forward_fix is described as non-lossy but still needing review (0.117958ms)
✔ image and config rollback completes and verifies health (1.12525ms)
✔ a database rollback is REFUSED without an explicit operator acknowledgement (0.179375ms)
✔ an acknowledged database restore proceeds and carries the loss statement (0.194917ms)
✔ forward_fix runs the migration and never touches a backup (0.166583ms)
✔ post-rollback health failure is reported and opens an incident (2.112083ms)
✔ a throwing health probe is treated as unverified, not as healthy (0.447333ms)
✔ a failing rollback step aborts the remaining scopes (0.297458ms)
✔ incomplete plans are refused rather than half-applied (0.246166ms)
✔ outcomes are frozen (0.486833ms)
✔ a healthy component is never restarted (1.207292ms)
✔ component crash -> bounded restart -> recovery on the 2nd attempt (2.443ms)
✔ component crash -> restarts exhausted -> ESCALATION via incident.opened (0.329125ms)
✔ restart backoff follows the configured sequence and never sleeps for real (0.223416ms)
✔ a restart that throws still escalates rather than looping forever (0.32175ms)
✔ a restart failing with a NON-retryable class is not retried (0.234083ms)
✔ outcomes are frozen (0.425791ms)
✔ TimeoutError carries its label and timeout, and is a real Error (0.924958ms)
✔ isTimeoutError is stricter than a name check (0.29675ms)
✔ withTimeout rejects with a real TimeoutError carrying the label and budget (0.978917ms)
✔ withTimeout resolves the work and still cancels the timer (0.160583ms)
✔ a rejecting operation propagates its own error, not a TimeoutError (0.19575ms)
✔ isPinnedVersion accepts digests and semver, rejects every floating tag (2.035167ms)
✔ imageRefIsPinned rejects untagged and floating image references (0.212875ms)
✔ a floating-tag update is REJECTED before any snapshot or deploy happens (1.282375ms)
✔ a floating image ref with a pinned version is still rejected (0.23175ms)
✔ validateProposal rejects a no-op upgrade (0.134959ms)
✔ happy path walks every stage in order and completes (0.427ms)
✔ the three staging gates run in parallel, not sequentially (0.476083ms)
✔ a failed security gate refuses production and never asks for promotion (0.219875ms)
✔ all gates green is NOT enough: production requires operator promotion (0.231792ms)
✔ AUTO-ROLLBACK fires when the post-deploy health check fails (0.493291ms)
✔ a failed production deploy also auto-rolls back (0.266ms)
✔ a failed staging deploy stops the pipeline and leaves production alone (0.197416ms)
✔ runs are frozen (0.463458ms)
ℹ tests 140
ℹ suites 0
ℹ pass 140
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 403.5295
```

### 2. Whole repository — `node --test "packages/**/*.test.ts" "tests/**/*.test.ts"`

Exit code: `0` — 928/928 passing, 0 failing.

#### VERBATIM summary

```
ℹ tests 928
ℹ suites 0
ℹ pass 928
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 3259.026875
```

### 3. Type check — repo-wide

```
$ "$TC/node_modules/.bin/tsc" --noEmit --typeRoots "$TC/node_modules/@types"
$ echo $?
0
```

Zero errors, zero bytes of output. No `npm install` was run in the repo and TypeScript was not
added to `package.json` — the checker lives entirely in the scratchpad harness.

### 4. Gate scanners

```
$ node scripts/scan-prohibited-providers.ts
scanned 199 file(s), excluded 6 path(s) by policy, skipped 0
PASS: no prohibited provider references found
$ echo $?
0

$ node scripts/scan-secrets.ts
secrets-scan: CLEAN (/Users/mkazi/AI Automation July/mk-ai-org) — 0 expected skip(s)
$ echo $?
0
```

Both exit 0 with no exclusion added.

### Consumer breakage

None outstanding. Both B-18 consumer issues were fixed by the teams that own the files (Team J
applied the `endpoints: loopbackEndpoints()` fixture line; task-service now resolves endpoints
in `config.ts` and threads them through `wiring.ts`, and also fixed the `createSelfAwareFetch`
origin-vs-port edge Team I flagged). The `RetryExhaustedError` deletion breaks nothing:
`grep -rn RetryExhaustedError packages/ tests/ scripts/` returns no code references.

### Constraint checks

- Every file in `packages/reliability/` is under 400 lines. Largest source file:
  `update-pipeline.ts` at 299, then `health.ts` at 298; largest test file:
  `health-endpoints.test.ts` at 296.
- No `enum`, `namespace`, decorators or parameter properties (grep-verified clean).
- All relative imports carry the `.ts` extension (grep-verified clean).
- Zero npm dependencies; no `node_modules` in the repo. Only `node:test`,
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
- **No probe has ever contacted a real service.** Not once, in any run, before or after
  B-18. Every HTTP check went through an injected fetch-like fake; postgres, litellm, n8n,
  openclaw and task-service were never running during these tests. The B-18 fix is verified
  as *string routing* — the URLs the injected transport received — and nothing more. Nobody
  has yet confirmed that `http://openclaw:8787` resolves inside the compose network, that
  litellm answers `/health/liveliness` at all, or that `/healthz` is the right n8n path on
  the pinned version. Those are DNS, deployment and vendor facts that only a running stack
  can settle. B-18 is closed as a code defect; it is NOT closed as a deployment claim.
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

1. **The per-component URLs are unproven against a real network.** See the Not-verified
   section: the fix routes strings correctly, and that is all any test here can show. A
   wrong-but-well-formed URL in `.env` produces a green probe against the wrong service.
2. **A misconfigured endpoint now reads as `critical`, the same word as an outage.** The
   detail string distinguishes them ("endpoint not configured: N8N_BASE_URL is unset or
   empty" vs "HTTP 502"), but an operator or alert rule that reads only `status` cannot tell
   a config fault from a down service. Considered and accepted: a separate `misconfigured`
   status would change `HealthStatus`, which other packages consume. Worth revisiting if
   alerting is built on top of this.
3. `withTimeout` bounds how long a caller waits, not how long the underlying operation
   runs. A hung `fetch` still holds its socket until the runtime gives up. An
   `AbortSignal` should be threaded through the fetch-like interface in Phase 2.
4. The breaker is per-process. Multiple task-service replicas would each keep their own
   state, so the effective failure threshold multiplies by the replica count. Fine at
   Phase 1's single-instance scale; needs shared state before scaling out.
5. Dead-letter idempotency relies on callers supplying a genuinely stable
   `idempotency_key`. A caller that derives the key from a timestamp defeats it.
6. `budget-guard.ts` is a pure decision function. It is only as good as the
   `BudgetState` the caller passes in; the spend-accounting writer is core's.
7. Loop detection compares action fingerprints. A task that varies one irrelevant
   argument each attempt will not fingerprint-match and will only be caught by the
   iteration cap.

## Blockers

None for Team I's own scope. B-18 is closed as a code defect. Downstream integration needs,
from other owners:
- **Deployment owner** must populate `LITELLM_BASE_URL`, `N8N_BASE_URL`, `OPENCLAW_BASE_URL`
  and `TASK_SERVICE_BASE_URL` in the deployed environment. The code now reads them correctly;
  until they are set, `/health` honestly reports those components as unconfigured.
- core / task-service must call `admitIntake` before accepting work and `evaluateBudget`
  before spending, and must persist the returned envelopes.
- Team B's backup script must write a manifest row (`recordBackup`) and its restore drill
  must call `recordRestoreDrill`, or `verifyBackupPosture` will correctly report `untested`.
- The Postgres `SqlClient` adapter must exist before any of this runs in production.

## Rollback of this work

Additive only: delete `packages/reliability/` and this file. No shared file, no
contract, no other team's directory was modified.

The B-18 change specifically: revert `packages/reliability/health.ts`,
`packages/reliability/health.test.ts` and `packages/reliability/failure-injection.test.ts`,
and delete `packages/reliability/health-endpoints.ts`. That restores the single-`host` shape
and the 123-test baseline — and restores the defect, so it is a rollback of last resort.

## Handoff / next action

1. Populate `LITELLM_BASE_URL` / `N8N_BASE_URL` / `OPENCLAW_BASE_URL` /
   `TASK_SERVICE_BASE_URL` in the deployed environment. The task-service wiring is done.
2. First time a real stack is up, hit each of the four probe paths by hand and record the
   status codes here. That — not this test suite — is what turns B-18 from "fixed in code" into
   "verified in the environment it exists for".
3. Still outstanding from before: wire `admitIntake` + `evaluateBudget` into the task intake
   path in core, and have Team B's backup and restore scripts record manifests and drills, then
   re-verify `verifyBackupPosture` against real manifests.
