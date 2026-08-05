# Team I — Monitoring, Recovery, Backup, Restore, Update, Rollback

**Agent:** team-i (I1–I6 combined)
**Directory owned:** `packages/reliability/` (plus this status file)
**Date:** 2026-08-04, revised 2026-08-05 (blocker B-18)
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
| `retry.ts` | 258 | Bounded retry: exponential backoff + injected jitter, attempt cap, total-deadline cap, failure classifier (auth/validation/policy/fatal never retried) |
| `dead-letter.ts` | 264 | DLQ over `SqlClient`, idempotent on `EventEnvelope.idempotency_key`; enqueue / list / requeue / quarantine, auto-quarantine past the requeue limit |
| `health.ts` | 298 | postgres + litellm + n8n + openclaw + task-service + disk/RAM/queue-depth, parallel with per-check timeout, named WARN/CRITICAL thresholds, emits `health.check` |
| `health-endpoints.ts` | 138 | **B-18 fix.** One base URL per HTTP component: validation, env resolution, explicit loopback helper. No shared host, no silent default |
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
| 11 × `*.test.ts` | 2 845 | 134 deterministic tests, no real sleeps |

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

Exit code: `0` — 134/134 passing (was 123 before B-18; +11 new).

#### VERBATIM output

```
✔ no manifest at all is reported as missing (5.841458ms)
✔ a fresh backup with a recent successful drill is ok (26.023083ms)
✔ an untested backup is NOT treated as a working backup (0.902542ms)
✔ a failed restore drill does not count as tested (0.854792ms)
✔ an overdue restore drill is reported as untested (1.328292ms)
✔ a backup older than the freshness limit is stale (0.949417ms)
✔ an implausibly small dump is suspect (0.646417ms)
✔ a malformed checksum is suspect (0.555208ms)
✔ a silently truncated backup is caught by the size-ratio floor (0.646208ms)
✔ a modest size decrease is accepted (0.776917ms)
✔ backup.completed and restore.tested events match the frozen contract (0.57925ms)
✔ re-recording the same manifest id upserts instead of duplicating (0.874833ms)
✔ verdicts are per target (7.543917ms)
✔ an ordinary routine task inside every limit is allowed (1.254209ms)
✔ the MONTHLY hard stop BLOCKS rather than warns (0.498125ms)
✔ a job that would cross the hard stop is blocked before it runs (1.097417ms)
✔ the hard stop still permits read-only status reads (0.196375ms)
✔ emergency stop blocks new spending work (0.191375ms)
✔ premium is refused by default and allowed only when explicitly enabled (0.157166ms)
✔ iteration, execution-time and context caps each block (0.217791ms)
✔ concurrent expensive job cap blocks a second heavy job but not a routine one (0.134583ms)
✔ per-task target overruns warn rather than block (0.227125ms)
✔ monthly and daily warning thresholds warn (0.2525ms)
✔ blocking conditions are evaluated before warning conditions (0.130625ms)
✔ verdicts are frozen (0.421875ms)
✔ a runaway loop repeating the same failing action is quarantined, not retried (0.568125ms)
✔ different failing actions are not a loop (0.145417ms)
✔ a success breaks the failure streak (0.175125ms)
✔ exceeding the iteration cap quarantines even without repeats (0.203666ms)
✔ recordAction is immutable and bounds its history (0.185042ms)
✔ fingerprints are stable across key ordering but differ on values (0.187333ms)
✔ starts closed and admits calls (1.164625ms)
✔ opens exactly at the failure threshold (0.3365ms)
✔ failures outside the rolling window do not accumulate (0.981833ms)
✔ rejects fast while open WITHOUT calling downstream (2.129125ms)
✔ transitions to half_open after the cooldown elapses (0.616292ms)
✔ one failure in half_open re-opens and restarts the cooldown (0.252459ms)
✔ half_open rejects a second concurrent trial beyond capacity (0.159125ms)
✔ N successes in half_open close the breaker (0.181416ms)
✔ a timed-out call counts as a failure and can open the breaker (6.9605ms)
✔ a success in closed state prunes aged failures and keeps the breaker closed (0.317ms)
✔ trip() forces open and reset() returns to a clean closed state (0.286625ms)
✔ snapshots are frozen so callers cannot mutate breaker state (0.197625ms)
✔ enqueue stores the full payload, attempt count and reason (20.288958ms)
✔ is idempotent on idempotency_key: a replayed failure creates no duplicate (1.541875ms)
✔ a burst of ten identical replays still yields one dead letter (1.751417ms)
✔ distinct idempotency keys create distinct dead letters (1.076416ms)
✔ requeue path: requeue twice, then the third attempt quarantines (7.067292ms)
✔ a quarantined letter cannot be requeued again (4.220209ms)
✔ explicit quarantine records the operator reason (10.950125ms)
✔ missing ids are reported, not thrown (2.908583ms)
✔ list filters by status and honours the limit (2.796792ms)
✔ dead letters survive a database reopen (6.255833ms)
✔ intake is open before any stop is engaged (4.748459ms)
✔ only risky, still-cancellable in-flight work is marked (0.228958ms)
✔ stop refuses new intake, still serves reads, and marks risky work (3.07275ms)
✔ emergency.stop event matches the frozen envelope contract (0.67525ms)
✔ engaging twice is safe and reports already_stopped (0.814417ms)
✔ resume restores intake, releases marks and emits emergency.resume (0.929541ms)
✔ resume on an already-running system reports resumed=false (0.440375ms)
✔ FULL CYCLE: stop -> process restart -> status readable -> resume (7.619083ms)
✔ provider outage: retry, breaker opens, dead letter, then recovery (7.563167ms)
✔ duplicate event delivery causes exactly one side effect (1.707792ms)
✔ a critical component escalates when bounded restarts do not fix it (2.541541ms)
✔ a stopped system refuses spending work but still answers status (1.449583ms)
✔ B-18: each component is probed with ITS OWN base URL, not one shared host (20.950875ms)
✔ B-18: a per-host failure is attributed to the component that owns that host (4.600459ms)
✔ a missing URL makes that component critical and names the missing env var (1.145709ms)
✔ an empty or whitespace-only URL is treated as missing, not as a valid base (0.167834ms)
✔ a malformed URL is critical and names the env var, and is never probed (0.8835ms)
✔ a non-http scheme and an embedded credential are both refused (0.310792ms)
✔ with NO endpoints at all every HTTP component is critical and nothing is probed (0.883375ms)
✔ a trailing slash on the base URL does not double the separator (0.146292ms)
✔ loopbackEndpoints derives every port from the frozen SERVICE_PORTS contract (0.168584ms)
✔ resolveHealthEndpoints reads exactly the env names declared in .env.example (0.725125ms)
✔ the litellm probe never uses the billable bare /health path (0.330833ms)
✔ threshold classification uses the named constants (3.136167ms)
✔ aggregate is critical-dominant then degraded-dominant (0.285042ms)
✔ all components healthy yields an overall healthy report (5.417583ms)
✔ HTTP checks target the ports from the frozen SERVICE_PORTS contract (2.156416ms)
✔ a single hung check does NOT hang the aggregate (1.736375ms)
✔ a hung host-metrics reader marks all three host components critical (2.073291ms)
✔ a non-2xx HTTP response is critical and carries the status code (1.071709ms)
✔ a throwing check becomes critical rather than rejecting the report (3.033125ms)
✔ a slow-but-successful response is degraded, not critical (0.957833ms)
✔ host thresholds drive degraded and critical states (9.628833ms)
✔ postgres check fails closed when no SqlClient is supplied (0.592834ms)
✔ postgres check passes against a real SELECT 1 (0.712916ms)
✔ health.check event matches the frozen envelope contract (0.865417ms)
✔ reports are frozen (0.914375ms)
✔ succeeds on the 3rd attempt (7.905209ms)
✔ backoff delays follow the expected exponential sequence (2.525792ms)
✔ gives up at the attempt cap (1.049708ms)
✔ respects the total deadline even when attempts remain (0.750125ms)
✔ never retries a non-retryable class (0.581417ms)
✔ classifier recognises auth, validation and policy failures without annotation (0.316209ms)
✔ timeouts and rate limits ARE retryable (0.130833ms)
✔ a timeout is retried and can still succeed (0.230167ms)
✔ backoff is capped by max_delay_ms (0.163708ms)
✔ jitter stays inside +/- jitter_ratio and is centred on the base delay (0.492542ms)
✔ jitter is actually applied to the waits the timer sees (0.35725ms)
✔ outcome delays array is frozen (2.328708ms)
✔ image + config rollback is described as non-lossy (0.918875ms)
✔ a database point-in-time restore states the real data-loss window (0.152083ms)
✔ an unbounded loss window is reported as UNKNOWN, never as zero (0.109125ms)
✔ forward_fix is described as non-lossy but still needing review (0.101834ms)
✔ image and config rollback completes and verifies health (0.951791ms)
✔ a database rollback is REFUSED without an explicit operator acknowledgement (0.153083ms)
✔ an acknowledged database restore proceeds and carries the loss statement (0.167208ms)
✔ forward_fix runs the migration and never touches a backup (0.137834ms)
✔ post-rollback health failure is reported and opens an incident (1.358334ms)
✔ a throwing health probe is treated as unverified, not as healthy (0.498959ms)
✔ a failing rollback step aborts the remaining scopes (0.276709ms)
✔ incomplete plans are refused rather than half-applied (0.32625ms)
✔ outcomes are frozen (0.458667ms)
✔ a healthy component is never restarted (0.968667ms)
✔ component crash -> bounded restart -> recovery on the 2nd attempt (2.322542ms)
✔ component crash -> restarts exhausted -> ESCALATION via incident.opened (0.323708ms)
✔ restart backoff follows the configured sequence and never sleeps for real (0.208542ms)
✔ a restart that throws still escalates rather than looping forever (0.267ms)
✔ outcomes are frozen (0.398542ms)
✔ isPinnedVersion accepts digests and semver, rejects every floating tag (1.831875ms)
✔ imageRefIsPinned rejects untagged and floating image references (0.189959ms)
✔ a floating-tag update is REJECTED before any snapshot or deploy happens (1.152208ms)
✔ a floating image ref with a pinned version is still rejected (0.209583ms)
✔ validateProposal rejects a no-op upgrade (0.122459ms)
✔ happy path walks every stage in order and completes (0.355208ms)
✔ the three staging gates run in parallel, not sequentially (0.409167ms)
✔ a failed security gate refuses production and never asks for promotion (0.185209ms)
✔ all gates green is NOT enough: production requires operator promotion (0.186042ms)
✔ AUTO-ROLLBACK fires when the post-deploy health check fails (0.405625ms)
✔ a failed production deploy also auto-rolls back (0.224417ms)
✔ a failed staging deploy stops the pipeline and leaves production alone (0.1515ms)
✔ runs are frozen (0.384041ms)
ℹ tests 134
ℹ suites 0
ℹ pass 134
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 395.208083
```

### 2. Whole repository — `node --test "packages/**/*.test.ts" "tests/**/*.test.ts"`

Exit code: `1` — 884/886 passing, 2 failing. **Neither failure is in
`packages/reliability/`**; both are the same stale Team J fixture, detailed under "Consumer
breakage" below. Baseline before this change was 874/874 (the repo total moved during the
session because other teams were committing in parallel).

#### VERBATIM summary and failures

```
ℹ tests 886
ℹ suites 0
ℹ pass 884
ℹ fail 2
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 3337.068083

✖ failing tests:

test at tests/redteam/j3-failure-injection.test.ts:270:1
✖ J3: an HTTP dependency that never responds does not hang the health aggregate (8.106125ms)
  AssertionError [ERR_ASSERTION]: The input did not match the regular expression /no response within/. Input:
  
  'litellm endpoint not configured: LITELLM_BASE_URL is unset or empty'
  
      at TestContext.<anonymous> (file:///Users/mkazi/AI%20Automation%20July/mk-ai-org/tests/redteam/j3-failure-injection.test.ts:284:12)
      at async Test.run (node:internal/test_runner/test:1389:7)
      at async Test.processPendingSubtests (node:internal/test_runner/test:960:7) {
    generatedMessage: true,
    code: 'ERR_ASSERTION',
    actual: 'litellm endpoint not configured: LITELLM_BASE_URL is unset or empty',
    expected: /no response within/,
    operator: 'match',
    diff: 'simple'
  }

test at tests/redteam/j3-failure-injection.test.ts:291:1
✖ J3: host metrics that never resolve do not hang the aggregate either (1.156584ms)
  AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:
  + actual - expected
  
  + 'critical'
  - 'healthy'
  
      at TestContext.<anonymous> (file:///Users/mkazi/AI%20Automation%20July/mk-ai-org/tests/redteam/j3-failure-injection.test.ts:300:10)
      at async Test.run (node:internal/test_runner/test:1389:7)
      at async Test.processPendingSubtests (node:internal/test_runner/test:960:7) {
    generatedMessage: true,
    code: 'ERR_ASSERTION',
    actual: 'critical',
    expected: 'healthy',
    operator: 'strictEqual',
    diff: 'simple'
  }
```

### 3. Gate scanners

```
$ node scripts/scan-prohibited-providers.ts
scanned 191 file(s), excluded 6 path(s) by policy, skipped 0
PASS: no prohibited provider references found
$ echo $?
0

$ node scripts/scan-secrets.ts
secrets-scan: CLEAN (/Users/mkazi/AI Automation July/mk-ai-org) — 0 expected skip(s)
$ echo $?
0
```

Both exit 0 with no exclusion added. The scanners' ability to fail is proven by the repo's own
scanner self-tests (`tests/scripts/scan-secrets.test.ts`), which pass in run 2 above.

### Consumer breakage — reported, NOT edited

**1. `tests/redteam/j3-failure-injection.test.ts` (Team J) — caused by this change.**
Their local `healthDeps()` helper predates B-18 and supplies no `endpoints`. Under the new
fail-loud rule its four HTTP components correctly report "endpoint not configured", so two
assertions that expected them healthy or timing out now fail:

- `J3: an HTTP dependency that never responds does not hang the health aggregate`
- `J3: host metrics that never resolve do not hang the aggregate either`

*Fix, for Team J to apply to their own file:* add one line to their `healthDeps()` literal —
`endpoints: loopbackEndpoints(),` — and import `loopbackEndpoints` from
`packages/reliability/index.ts`. Team I verified this restores both assertions by running a
standalone copy of their two tests with that single line added (2/2 pass); their file was not
touched.

**2. `packages/task-service/control.ts` `healthReport()` — runtime consequence, no test
failure.** It also calls `runHealthChecks` without `endpoints`. Its tests still pass — they
only assert `/health` returns 200 with a non-empty component list — but at runtime all four
HTTP components will now report critical with "endpoint not configured" until the service
passes `resolveHealthEndpoints(process.env)` (or `loopbackEndpoints()` on a single box). That
is the intended fail-loud behaviour, and it is the wiring the reporter of B-18 asked for.
`endpoints` is a required property, so a `tsc` pass would flag both call sites; this repo has
no type-check step, only type stripping.

One related sharp edge for the task-service owner, not fixed here because it is their file:
`createSelfAwareFetch` in `packages/task-service/probes.ts` detects the self target by
comparing `new URL(url).port` to `SERVICE_PORTS.task_service`. If `TASK_SERVICE_BASE_URL` is
ever set without an explicit port (`https://tasks.example.com`), `parsed.port` is `''`, the
self short-circuit misses, and `/health` calls its own `/health`.

*Recorded for anyone comparing intermediate runs:* a third failure —
`packages/telegram/dispatcher.test.ts`, an undefined approval token reaching
`isWellFormedApprovalToken` — appeared partway through this session from a concurrent edit in
`packages/telegram/`, unrelated to this package (no telegram or core file imports
`packages/reliability/`). Its owner resolved it before the final run above.

### Constraint checks

- Every file in `packages/reliability/` is under 400 lines. `health.test.ts` reached 498 with
  the new tests, so the B-18 suite was split into `health-endpoints.test.ts` (296) rather than
  left over the limit; `health.test.ts` is back to 257. Largest source file:
  `update-pipeline.ts` at 299, then `health.ts` at 298.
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
- **Team J** must add `endpoints: loopbackEndpoints()` to the `healthDeps()` fixture in
  `tests/redteam/j3-failure-injection.test.ts` — 2 failing assertions until they do.
- **task-service** must pass `resolveHealthEndpoints(process.env)` into `runHealthChecks`
  from `packages/task-service/control.ts`, and the four `*_BASE_URL` names must be populated
  in the deployed environment. Until then `/health` honestly reports the components as
  unconfigured.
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

1. Team J: one-line fixture fix in `tests/redteam/j3-failure-injection.test.ts` to take the
   repo back to green.
2. task-service: pass `resolveHealthEndpoints(process.env)` into `runHealthChecks` and populate
   `LITELLM_BASE_URL` / `N8N_BASE_URL` / `OPENCLAW_BASE_URL` / `TASK_SERVICE_BASE_URL` in the
   deployed environment.
3. First time a real stack is up, hit each of the four probe paths by hand and record the
   status codes here. That — not this test suite — is what turns B-18 from "fixed in code" into
   "verified in the environment it exists for".
4. Still outstanding from before: wire `admitIntake` + `evaluateBudget` into the task intake
   path in core, and have Team B's backup and restore scripts record manifests and drills, then
   re-verify `verifyBackupPosture` against real manifests.
