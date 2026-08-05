# Status — task-service (blocker B-15)

Owner: Task Service Engineer. Scope: `packages/task-service/` only. No file outside that
directory and this status file was created or modified.

## Assignment

Close **B-15**: `infra/docker/task-service.Dockerfile` runs `packages/gateway/server.ts`, which does
not exist, so the `task-service` container in `infra/docker-compose.yml` cannot start. Build the
HTTP entrypoint the compose file and the n8n workflows are already written against, implementing
`coordination/interface-contracts/service-contracts.md` (Contracts 1–6) by composing the existing,
tested packages rather than reimplementing them.

## What was built

| File | Lines | Purpose |
|---|---|---|
| `config.ts` | 177 | The ONLY place that reads `process.env`. Validates at startup and throws; port comes from `SERVICE_PORTS.task_service`. |
| `wiring.ts` | 168 | The real object graph: SQLite client, `migrate()`, `initEmergencyStop()`, `TaskService`, `ApprovalService`, `DeadLetterQueue`, `IntegrationService`. Every dependency injectable. |
| `classify.ts` | 258 | Envelope validation and intake classification. Reuses `INTENT_ROUTING` / `INTENT_RISK_FLOOR` / `maxRisk` from `packages/telegram/router-tables.ts` so HTTP and Telegram classify identically. Defines the canonical approval payload. |
| `budget.ts` | 228 | Spend windows from `cost_ledger`, `BudgetState` assembly, dual adjudication (`preflight` + `evaluateBudget`), and the `/cost` report with a ledger-vs-`tasks.spent_usd` reconciliation flag. |
| `intake.ts` | 240 | Contract 1 pipeline, in the specified order. Dead-letters internal failures. |
| `report.ts` | 286 | Contract 2. The service transitions and prices; the worker only reports. |
| `control.ts` | 246 | Contract 5 (stop / resume / safe cancel), health aggregate, liveness, DB probe, `/status`, `/cost`. |
| `route-kit.ts` | 71 | Route contract + `requiresSecret()` derived from a 3-path public allowlist. |
| `approval-routes.ts` | 199 | Contract 4 handlers: create, decide, and both payload-hash forms. |
| `routes.ts` | 213 | Task handlers, the route table, the segment matcher. |
| `server.ts` | 251 | `node:http` plumbing and the container entrypoint. Auth-before-body, body cap, JSON guard, graceful SIGTERM. |
| `probes.ts` | 133 | Host metrics (`statfs`/`os`) and the self-probe short circuit, matched by ORIGIN and effective port so a defaulted port cannot make `/health` recurse. |
| `telegram-adapter.ts` | 223 | Satisfies `dispatcher.ts`'s `TaskService`, `ApprovalLookup` and `currentPayloadHash`. |
| `test-support.ts` | 199 | Harness: real listener, real on-disk SQLite, real `fetch`. |
| `*.test.ts` (8 files) | 1,791 | 71 tests. |

Zero npm dependencies. Node stdlib only (`node:http`, `node:crypto`, `node:sqlite`, `node:fs`,
`node:os`, `node:test`, `node:assert/strict`). Erasable TypeScript syntax only; every relative
import carries its `.ts` extension. No file exceeds 300 lines.

## Route table

20 routes. `X-MK-Webhook-Secret` (compared in constant time against `TELEGRAM_WEBHOOK_SECRET`) is
required on every route except the three probe paths, which infrastructure calls without headers —
verified against `automation/n8n/workflows/03-health-monitor.json`. The rule is derived from a
public-path allowlist, not from a per-route flag, so a route added tomorrow is authenticated by
default; `http-surface.test.ts` enumerates the table itself, so a new route cannot skip the check.

| Method | Path | Secret | Purpose |
|---|---|---|---|
| POST | `/tasks` | yes | Contract 1 intake. `EventEnvelope<TaskIntake>` → `{task_id, state, requires_approval}` |
| GET | `/tasks?state=` | yes | Tasks in one state (this is the queue a worker would poll) |
| GET | `/tasks/:id` | yes | One task |
| GET | `/tasks/:id/payload-hash` | yes | Task-keyed binding hash for `DispatchDeps.currentPayloadHash` |
| POST | `/tasks/:id/claim` | yes | Worker claims a queued task; the SERVICE performs `queued → running` |
| POST | `/tasks/:id/report` | yes | Contract 2 worker outcome; the service transitions and writes the ledger |
| POST | `/approvals` | yes | Creates an approval bound to the stored task (n8n workflows 01 and 05) |
| POST | `/approvals/:id/decide` | yes | Contract 4 decision, delegated to core's `ApprovalService` |
| GET | `/approvals/:id/payload-hash` | yes | Approval-keyed binding: bound vs current, full hash, `matches` |
| GET | `/cost` | yes | Spend summary from the ledger + frozen `BUDGET` limits |
| GET | `/status` | yes | Read-only operator summary; answers while stopped |
| GET | `/healthz` | **no** | Liveness. The compose healthcheck and n8n workflow 03 target |
| GET | `/health` | **no** | Reliability health aggregate. The `HTTP_TARGETS` target for this service |
| GET | `/internal/health/postgres` | **no** | Database probe; states which backend actually answered |
| POST | `/control/stop` | yes | Contract 5 emergency stop |
| POST | `/control/resume` | yes | Contract 5 controlled resume |
| POST | `/internal/intake/disable` | yes | n8n workflow 08's name for the stop |
| POST | `/internal/intake/enable` | yes | n8n workflow 08's name for the resume |
| POST | `/internal/tasks/cancel` | yes | Safe cancel: state transition only, and says so |
| POST | `/internal/components/restart` | yes | **501 refusal** — this service has no container-control capability |

## Decisions worth challenging

1. **Intake order is the contract's order, literally.** Stop and budget checks run *before* the
   idempotency lookup. Consequence: replaying an already-accepted envelope while the system is
   stopped is refused rather than acknowledged. Refusing is the safe direction, but it is a
   deliberate behaviour, not an accident.
2. **The raw approval token is returned by the two approval-CREATING responses, and nowhere else.**
   Contract 4 requires `requestApproval` to return the token exactly once and stores only its
   sha256; if the creating response withheld it, no approval could ever be decided and the gate
   would be decorative. It is never logged, never re-derivable, never present on a read route.
   Every other response is free of secrets, environment values and tokens — asserted by test.
3. **`unpriceable` blocks, everywhere.** At intake (task not created) and on a worker report (whole
   report refused, dead-lettered, no ledger row, no transition). A worker's own `usd` figure is
   recorded as `claimed_usd` for comparison and never lands in `cost_ledger`; the service prices the
   call itself from the registry.
4. **`success` maps to `validating`, not `completed`.** Asserted directly.
5. **`needs_approval` does not transition the task.** `LEGAL_TRANSITIONS` has no
   `running → awaiting_approval` edge. The task stays where it is and the approval blocks execution,
   rather than the state machine being bent to fit.
6. **A PostgreSQL `DATABASE_URL` is a loud startup failure**, naming B-10, rather than a silent
   fallback to a local file. Verified as a real process: exit code 1, and the refusal message
   contains no fragment of the value.
7. **`/health` short-circuits its own target.** `HTTP_TARGETS` includes `task-service` at `/health`;
   answering that with a real self-request would recurse. A process executing the handler is alive,
   so the self target is answered from that fact. Every other component is probed over the network.
8. **`/health` always returns HTTP 200** with the report inside. Returning 503 when a peer is down
   would make the reliability aggregate mark *this* service critical because of another component.
   Liveness is `/healthz`.

## Verification performed

### Test suite — VERBATIM

```
$ cd "/Users/mkazi/AI Automation July/mk-ai-org" && node --test "packages/task-service/**/*.test.ts"
✔ a different allowlisted operator can approve, and the decision is recorded (100.181667ms)
✔ the requester cannot decide their own approval (175.443083ms)
✔ a decider outside TELEGRAM_ALLOWED_USER_IDS is refused (27.87725ms)
✔ a wrong token of the correct shape is refused, and the approval stays pending (107.200625ms)
✔ approving one payload approves nothing else: a changed goal is a payload_mismatch (57.206667ms)
✔ a token is single use: the second decision is refused (32.705875ms)
✔ payload-hash returns the FULL bound hash and reports a match (31.151125ms)
✔ payload-hash fails closed for an unknown approval id (15.272958ms)
✔ payload-hash reports a mismatch once the underlying task changes (22.308333ms)
✔ POST /approvals binds to the stored task, not to a caller-supplied payload (25.274666ms)
✔ POST /approvals refuses an action outside ACTIONS_REQUIRING_APPROVAL (17.062125ms)
✔ every required name is missing-checked, one at a time (6.81775ms)
✔ TELEGRAM_ALLOWED_USER_IDS must be DEFINED but may be empty (5.446708ms)
✔ the service reads only names that already exist in .env.example (0.892ms)
✔ a PostgreSQL DATABASE_URL is refused, and the refusal echoes none of the value (1.687875ms)
✔ a sqlite: or file: URL yields the absolute state path (0.822292ms)
✔ the port comes from the frozen SERVICE_PORTS contract, not from the environment (0.211625ms)
✔ policy flags must be exactly true or false (2.710334ms)
✔ a too-short shared secret fails startup (0.415042ms)
✔ describeConfig is safe to log: no secret, no path, no operator id (0.65025ms)
✔ every component appears in the report when endpoints are configured and answering (111.72775ms)
✔ a missing endpoint reports critical NAMING the variable, and never disappears (107.221959ms)
✔ a malformed endpoint is reported without echoing the configured value (59.7055ms)
✔ config resolves the endpoints once, and reports only which are configured (1.21625ms)
✔ effectivePort resolves a defaulted port from the scheme (0.248334ms)
✔ a self probe is recognised even when the base URL omits its port (0.195417ms)
✔ a self probe is recognised by port when no base URL is configured (0.264291ms)
✔ the self-aware fetch answers itself locally and delegates everything else (0.366125ms)
✔ /health stays answerable and self-consistent while emergency-stopped (122.913542ms)
✔ every route that requires the shared secret rejects a missing or wrong one (384.772708ms)
✔ the probe paths answer without a secret, because infrastructure calls them that way (63.576959ms)
✔ an oversized body is a clean 413 (23.28025ms)
✔ malformed JSON is a 400 and never takes the process down (30.323167ms)
✔ an unknown route is a 404 with no detail (18.817709ms)
✔ no response body contains the shared secret or any environment value (38.069291ms)
✔ reads answer: a task by id, a list by state, and an unknown state is refused (27.685291ms)
✔ the internal routes n8n calls answer honestly about what they did (35.442416ms)
✔ state survives a process-level restart: the database is closed and reopened (50.648167ms)
✔ MK_EMERGENCY_STOP=true at boot engages the durable stop (24.77725ms)
✔ shutdown is graceful: the listener stops and the database is closed (42.015417ms)
✔ intake accepts a valid envelope, returns a task id, and persists exactly one task (124.158708ms)
✔ the same idempotency_key posted twice yields one task row and the same id (110.9305ms)
✔ an email intent parks the task behind an approval and returns the one-time token once (131.5855ms)
✔ intake is refused while emergency-stopped, and /health and /status still answer (43.665875ms)
✔ a controlled resume reopens intake (32.707167ms)
✔ intake is blocked when the month has already reached the hard stop (17.111916ms)
✔ intake is blocked when the chosen model is unpriceable (14.2485ms)
✔ a malformed envelope is refused before anything is written (21.318791ms)
✔ a caller-supplied risk cannot go below the intent risk floor (21.3255ms)
✔ a worker report drives the transition the service decides on (157.643ms)
✔ a worker reporting success does NOT by itself mark the task completed (140.747625ms)
✔ an illegal transition is refused with an error naming both states, and nothing changes (35.387292ms)
✔ the cost row and the transition are atomic: ledger sum equals tasks.spent_usd (35.20725ms)
✔ an unpriceable model refuses the whole report: no cost row, no transition, dead-lettered (35.912292ms)
✔ a model that is not in the registry is refused rather than assigned a provider (51.593958ms)
✔ needs_approval creates a gate without transitioning the task (44.698125ms)
✔ a report for an unknown task is a 404 and writes nothing (15.593125ms)
✔ an unknown outcome is a 400 (25.607917ms)
✔ the adapter exposes exactly the three methods the dispatcher calls (39.1995ms)
✔ submit creates a task through HTTP and is idempotent per Telegram update (81.782541ms)
✔ submit surfaces a refusal instead of inventing a task id (109.808083ms)
✔ report answers the reads it can and refuses to fake the ones it cannot (87.196583ms)
✔ control stops and resumes the system (81.661334ms)
✔ control applies a decision when it carries real approval evidence (37.510459ms)
✔ control refuses a decision whose evidence is wrong, self-issued, or absent (41.917084ms)
✔ the payload-hash resolver returns a real sha256, and a refusal sentinel otherwise (87.508ms)
✔ the in-process ApprovalLookup finds a core-issued approval by its token hash (86.099375ms)
✔ a core-minted token fits Telegram callback data (96.8375ms)
✔ a hex encoding of the same entropy would exceed the callback budget (91.137667ms)
✔ a real token passes end to end through the adapter, callback data and verifier (126.813166ms)
✔ a malformed token hash is not looked up at all (11.889542ms)
ℹ tests 71
ℹ suites 0
ℹ pass 71
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 1481.425417
```

Whole-repository suite after this change: `node --test "packages/**/*.test.ts" "tests/**/*.test.ts"`
→ **tests 922, pass 922, fail 0**. Nothing outside this package was touched or broken.

### Type check (new gate)

```
$ TC=<scratch toolchain>
$ "$TC/node_modules/.bin/tsc" --noEmit --typeRoots "$TC/node_modules/@types"
(no output)
exit 0 — 0 errors, of which 0 in packages/task-service
```

TypeScript 5.9.3, run from the scratch toolchain; it is deliberately NOT a repository
dependency, so the zero-dependency invariant is intact. `tsc --listFiles` confirms 21
`packages/task-service` files are in the program, so this is real coverage rather than an
empty pass. The two errors this package owned are cleared:

- `control.ts(173,26)` — `endpoints` missing from `HealthDeps`. Fixed by the B-18 wiring below.
- `telegram-adapter.test.ts(131,41)` — `approval` missing from `ApprovalControlRequest`. Fixed
  by carrying real evidence, now that Team E has closed B-17.

Worth recording: **both were invisible to 900+ passing tests.** The first was a genuine
runtime defect — every HTTP component would have reported critical in production — and no
test caught it because the tests inject their own deps. Type checking found in seconds what
the suite structurally could not.

### Policy gates

```
$ node scripts/scan-prohibited-providers.ts
scanned 194 file(s), excluded 6 path(s) by policy, skipped 0
PASS: no prohibited provider references found
exit=0

$ node scripts/scan-secrets.ts
secrets-scan: CLEAN (/Users/mkazi/AI Automation July/mk-ai-org) — 0 expected skip(s)
exit=0
```

No scanner exclusion was added. Test fixtures compose their secret-shaped values from fragments at
runtime (`test-support.ts`), so no literal exists in source.

### Real-process boot check

`server.ts` spawned as a separate process on port 8080 with the container's environment shape, then
SIGTERMed:

```
healthz: {"ok":true,"service":"task-service","state_backend":"sqlite","stopped":false}
POST /tasks -> 201 {"task_id":"097c8eb0-...","state":"queued","requires_approval":false,...}
POST /tasks without secret -> 401
exit: {"code":0,"signal":null}
stdout: {"service":"task-service","level":"info","event":"listening","detail":"{\"port\":8080,...,\"routes\":20}"}
stdout: {"service":"task-service","level":"info","event":"shutdown_complete"}
```

Failure modes, also as real processes: a `postgres://` `DATABASE_URL` exits 1 naming B-10 and echoes
none of the value (the password in the test URL does not appear in the output); a missing `MK_ENV`
exits 1 naming `MK_ENV`.

## The two infra changes this package depended on have landed

Both were owned by the Program Director / Team B, and both are verified present in the tree:

1. `infra/docker/task-service.Dockerfile` →
   `CMD ["node", "--experimental-strip-types", "packages/task-service/server.ts"]`, and the
   `UNVERIFIED ENTRYPOINT TARGET` comment replaced with what was actually verified.
2. `infra/docker-compose.yml`, task-service block → service-scoped
   `DATABASE_URL: "file:/var/lib/mk/events/state.sqlite"`, deliberately not the shared
   `${DATABASE_URL}`, which must stay a real PostgreSQL URL for `litellm` and `backup`. The comment
   records that the override disappears when the `AsyncSqlClient` port lands.

B-15 is closed: the entrypoint exists, boots, serves, and exits 0 on SIGTERM. What has still never
happened is a container build or a `docker compose up` — see **Not verified**.

## Findings for other owners

- **Approval token format — RAISED HERE, NOW CLOSED as decision D-0008.** Core minted a
  64-character hex token while `packages/telegram/approval-card.ts` needs the token to fit
  Telegram's 64-byte `callback_data`, so a core-issued token could not travel in the button that
  was meant to approve it. Core now encodes the same 32 `randomBytes` as base64url —
  `TOKEN_BYTES` unchanged, entropy unchanged at 256 bits, only the encoding denser. Truncation was
  rejected. This package's canary has been converted from a recorded defect into a live guarantee
  plus a regression guard, both deriving their budgets from `TELEGRAM_CALLBACK_DATA_MAX_BYTES`,
  `APPROVAL_TOKEN_MAX_BYTES`, `APPROVAL_TOKEN_CHARS` and `TOKEN_BYTES` rather than hard-coding 43
  or 47:
  - `a core-minted token fits Telegram callback data` — a real minted token is well-formed per
    core's own derived constant, decodes back to `TOKEN_BYTES`, fits `buildCallbackData`, and
    round-trips through `parseCallbackData`.
  - `a hex encoding of the same entropy would exceed the callback budget` — the hex form of a real
    token's own bytes overflows both budgets and is refused by `buildCallbackData` and by
    `verifyCallback`. This is what makes a revert fail the build instead of resurfacing in
    production as an approval button that does nothing. Team C holds an equivalent guard; having
    it on both sides is correct, because either package can regress independently.
  - `a real token passes end to end through the adapter, callback data and verifier` — a
    service-minted token goes through `buildCallbackData` → `verifyCallback` (against this
    service's own payload-hash resolver) → `POST /approvals/:id/decide`, and the tampered-payload
    variant is refused with `payload_mismatch`.
  Fixtures were re-checked for hex-shaped assumptions: the forged-token fixture in
  `approvals.test.ts` is now built to `APPROVAL_TOKEN_CHARS` and asserted well-formed *before* it
  is presented, so `token_mismatch` can only be about its value and not its length; `intake.test.ts`
  pins the minted token's shape against core's constant. The `token_hash` assertions are unchanged
  and still expect 64 hex characters, because the stored value is a sha256 digest, which D-0008 does
  not touch — noted in `telegram-adapter.ts` so nobody "fixes" that regex later.
- **B-17 — CLOSED by Team E, in the direction this package argued for.** `ControlRequest` is
  now a discriminated union: an approve/reject carries a REQUIRED
  `approval: {approvalId, token}`, so a token-less decision cannot be constructed at all.
  The adapter therefore applies decisions for real, by spending the token on
  `POST /approvals/:id/decide` — no token-less path was added here, because that path would
  bypass Contract 4 for anyone who reached the port. A runtime guard still refuses malformed
  evidence, since a JavaScript caller can ignore the type; tested three ways (valid evidence
  applies, wrong token refuses with `token_mismatch`, self-approval refuses with
  `self_approval`, and absent evidence refuses without crashing — the approval stays pending
  in every refused case).
- **B-18 — CLOSED by Team I; wired through here.** `HealthDeps` now requires one base URL
  per HTTP component. This service resolves them ONCE in `config.ts` via
  `resolveHealthEndpoints(env)`, alongside every other environment read, so no handler
  touches `process.env`; `wiring.ts` carries them onto `Services` (overridable for tests) and
  `control.healthReport` passes them to `runHealthChecks`. The four names are deliberately
  NOT in the required set: an unset endpoint is not a startup failure, it surfaces at probe
  time as that component reporting critical and naming the variable. Making them required
  would make that fail-loud path unreachable. `describeConfig` reports which endpoints are
  configured by NAME only — a base URL is environment data and a misconfigured one can carry
  credentials.
- **A real recursion bug in `createSelfAwareFetch`, found by the Director's review.** The self
  target was identified by `Number(parsed.port) === SERVICE_PORTS.task_service`. `URL.port` is
  EMPTY for a defaulted port, so `TASK_SERVICE_BASE_URL=http://task-service` yielded NaN, the
  self-check missed, and `/health` would have fetched its own `/health` until the socket pool
  or the stack gave out. Now matched two ways — ORIGIN equality against the configured base
  URL (`URL.origin` normalises a defaulted port) and effective-port equality resolved from the
  scheme — with unit tests for the port-less, explicit-port, default-80, https-443 and
  unparseable cases. The real-process boot check now runs with a deliberately port-less
  `TASK_SERVICE_BASE_URL`, and `/health` answered 200 in 14 ms with the self component at
  `latency_ms: 0`, proving the short circuit fired rather than a network hop.
- **Transient red-team failure observed and now clear, reported rather than swallowed.** While the
  D-0008 change was landing, three repo-wide runs caught
  `tests/redteam/j1-cross-package-contracts.test.ts` failing at file level with
  `ReferenceError: generateApprovalToken is not defined` at line 599 — two new seam tests calling a
  symbol the file did not import (core's minter is `mintApprovalToken`). The file's own subtests
  then went uncounted, which is why one run reported 839 tests instead of 872. The current tree has
  the correctly-imported `mintApprovalToken`, and three consecutive `--test-concurrency=16`
  repo-wide runs are clean at 874/874. The file is not owned by this package and was not modified
  here; it is recorded only so the Director can confirm the fix is the intended one.
- **`/internal/components/restart` will always refuse.** n8n workflow 03 expects a restart; this
  service has no Docker socket and no orchestrator credential. It answers 501 and says so, so the
  workflow's escalation path is what actually runs.

## Not verified

Stated plainly, because a green suite here proves only what it exercised:

- **The service has never run inside a container.** Docker is not installed on this machine. No
  `docker build`, no `docker compose up`, no healthcheck execution, no `read_only` filesystem, no
  tmpfs, no volume mount, no tini signal forwarding. The Dockerfile also targets Node 24 with
  `--experimental-strip-types`; every run here was Node v26.5.0 with native type stripping.
- **It has never talked to PostgreSQL.** SQLite only — see blocker B-10 in
  `packages/contracts/sql.ts`. The synchronous `SqlClient` contract cannot be implemented against
  Postgres, so a `postgres://` URL is refused at startup instead of being faked. None of
  `schema.sql`'s GRANT/REVOKE/RLS statements have run.
- **It has never served a real Telegram webhook.** No bot token, no public HTTPS host, no Telegram
  update has ever reached this code. The Telegram seam is exercised only through the adapter against
  a local listener.
- **It has never dispatched work to a real worker, because no worker exists.** "Enqueue" means the
  task reaches `queued` and is readable at `GET /tasks?state=queued`. Nothing polls it. No
  `POST /v1/jobs` call is made to OpenClaw, no LiteLLM call is made, and every worker report in the
  tests was synthesised by the test.
- **No model call has ever been priced against a live provider.** Costs come from the local registry
  in `packages/gateway/registry-data.ts`.
- **The health aggregate's peer results are still not real.** litellm, n8n and openclaw do
  not exist on this machine. The suite injects a peer transport so the assertion is about
  aggregation and configuration handling, and the boot check points the three peers at
  `.invalid` hostnames, which fail DNS and correctly report critical. What is now verified is
  that each component is probed at ITS OWN configured base URL, that a missing endpoint
  reports critical naming the variable instead of vanishing, and that the self target never
  touches the network. What is NOT verified is a successful probe against a real peer.
- **No reverse proxy, no Traefik, no Cloudflare, no tailnet.** Rate limiting per chat id
  (`infra/dns-edge.md` calls it non-optional) is **not implemented here** — nothing in this service
  limits requests per operator.
- **Concurrency is untested under load.** Optimistic concurrency comes from core's conditional
  UPDATE and is covered by core's own suite; this package never ran two competing writers.
