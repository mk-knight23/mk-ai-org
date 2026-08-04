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
| `probes.ts` | 81 | Host metrics (`statfs`/`os`) and the self-check short circuit for the health aggregate. |
| `telegram-adapter.ts` | 223 | Satisfies `dispatcher.ts`'s `TaskService`, `ApprovalLookup` and `currentPayloadHash`. |
| `test-support.ts` | 199 | Harness: real listener, real on-disk SQLite, real `fetch`. |
| `*.test.ts` (6 files) | 1,381 | 60 tests. |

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
✔ a different allowlisted operator can approve, and the decision is recorded (72.698833ms)
✔ the requester cannot decide their own approval (68.819875ms)
✔ a decider outside TELEGRAM_ALLOWED_USER_IDS is refused (23.0315ms)
✔ a wrong token of the correct shape is refused, and the approval stays pending (24.019375ms)
✔ approving one payload approves nothing else: a changed goal is a payload_mismatch (24.210042ms)
✔ a token is single use: the second decision is refused (25.619375ms)
✔ payload-hash returns the FULL bound hash and reports a match (19.820292ms)
✔ payload-hash fails closed for an unknown approval id (11.679917ms)
✔ payload-hash reports a mismatch once the underlying task changes (17.809958ms)
✔ POST /approvals binds to the stored task, not to a caller-supplied payload (19.549333ms)
✔ POST /approvals refuses an action outside ACTIONS_REQUIRING_APPROVAL (13.490042ms)
✔ every required name is missing-checked, one at a time (1.992625ms)
✔ TELEGRAM_ALLOWED_USER_IDS must be DEFINED but may be empty (0.968208ms)
✔ the service reads only names that already exist in .env.example (0.407792ms)
✔ a PostgreSQL DATABASE_URL is refused, and the refusal echoes none of the value (0.342334ms)
✔ a sqlite: or file: URL yields the absolute state path (0.236708ms)
✔ the port comes from the frozen SERVICE_PORTS contract, not from the environment (0.142334ms)
✔ policy flags must be exactly true or false (0.494334ms)
✔ a too-short shared secret fails startup (0.168917ms)
✔ describeConfig is safe to log: no secret, no path, no operator id (0.944041ms)
✔ every route that requires the shared secret rejects a missing or wrong one (187.625625ms)
✔ the probe paths answer without a secret, because infrastructure calls them that way (34.33125ms)
✔ an oversized body is a clean 413 (14.860541ms)
✔ malformed JSON is a 400 and never takes the process down (24.448291ms)
✔ an unknown route is a 404 with no detail (13.399333ms)
✔ no response body contains the shared secret or any environment value (30.178083ms)
✔ reads answer: a task by id, a list by state, and an unknown state is refused (21.30475ms)
✔ the internal routes n8n calls answer honestly about what they did (26.115583ms)
✔ state survives a process-level restart: the database is closed and reopened (20.127583ms)
✔ MK_EMERGENCY_STOP=true at boot engages the durable stop (9.856958ms)
✔ shutdown is graceful: the listener stops and the database is closed (9.239458ms)
✔ intake accepts a valid envelope, returns a task id, and persists exactly one task (73.974834ms)
✔ the same idempotency_key posted twice yields one task row and the same id (29.912209ms)
✔ an email intent parks the task behind an approval and returns the one-time token once (23.85375ms)
✔ intake is refused while emergency-stopped, and /health and /status still answer (40.660084ms)
✔ a controlled resume reopens intake (27.721917ms)
✔ intake is blocked when the month has already reached the hard stop (13.662958ms)
✔ intake is blocked when the chosen model is unpriceable (14.65425ms)
✔ a malformed envelope is refused before anything is written (16.420333ms)
✔ a caller-supplied risk cannot go below the intent risk floor (17.534083ms)
✔ a worker report drives the transition the service decides on (82.495042ms)
✔ a worker reporting success does NOT by itself mark the task completed (67.380708ms)
✔ an illegal transition is refused with an error naming both states, and nothing changes (27.006542ms)
✔ the cost row and the transition are atomic: ledger sum equals tasks.spent_usd (32.322125ms)
✔ an unpriceable model refuses the whole report: no cost row, no transition, dead-lettered (24.139917ms)
✔ a model that is not in the registry is refused rather than assigned a provider (21.462042ms)
✔ needs_approval creates a gate without transitioning the task (23.767167ms)
✔ a report for an unknown task is a 404 and writes nothing (12.105625ms)
✔ an unknown outcome is a 400 (17.725834ms)
✔ the adapter exposes exactly the three methods the dispatcher calls (26.209333ms)
✔ submit creates a task through HTTP and is idempotent per Telegram update (94.734542ms)
✔ submit surfaces a refusal instead of inventing a task id (25.823584ms)
✔ report answers the reads it can and refuses to fake the ones it cannot (17.215333ms)
✔ control stops and resumes the system, and refuses a token-less approval (22.279583ms)
✔ the payload-hash resolver returns a real sha256, and a refusal sentinel otherwise (25.457458ms)
✔ the in-process ApprovalLookup finds a core-issued approval by its token hash (25.707916ms)
✔ a core-minted token fits Telegram callback data (16.734125ms)
✔ a hex encoding of the same entropy would exceed the callback budget (15.999583ms)
✔ a real token passes end to end through the adapter, callback data and verifier (33.392709ms)
✔ a malformed token hash is not looked up at all (7.279625ms)
ℹ tests 60
ℹ suites 0
ℹ pass 60
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 744.803375
```

Whole-repository suite after this change: `node --test "packages/**/*.test.ts" "tests/**/*.test.ts"`
→ **tests 874, pass 874, fail 0**, and three consecutive runs at
`--test-concurrency=16` are also 874/874. Nothing outside this package was touched or broken.

### Policy gates

```
$ node scripts/scan-prohibited-providers.ts
scanned 186 file(s), excluded 6 path(s) by policy, skipped 0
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
- **B-17 — `ControlRequest` carries no approval token.** `dispatcher.control({kind:'approve'})`
  cannot be applied, because this service exposes no token-less decision path — that path would
  bypass Contract 4 for anyone who reached the port. The adapter returns an explicit refusal that
  names `POST /approvals/:id/decide`. Closing this needs a `token` field on Team E's interface.
  Recorded as a blocker by the Program Director; not fixed here.
- **B-18 — `runHealthChecks` probes one host for all components.** `HealthDeps.host` is a single
  value, so inside compose the peer checks (`mk-litellm`, `mk-n8n`, `mk-openclaw`) will be
  attempted against `127.0.0.1` and report critical. `.env.example` declares no per-component host
  name, so this service cannot fix it without inventing one. Reliability owns the shape. Recorded
  as a blocker by the Program Director; not fixed here.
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
- **The health aggregate's peer results are fake in tests.** `litellm`, `n8n` and `openclaw` do not
  exist on this machine; the harness injects a peer `fetch` and fixed host metrics for determinism.
  What is verified is this service's aggregation and that `/health` keeps answering while stopped.
- **No reverse proxy, no Traefik, no Cloudflare, no tailnet.** Rate limiting per chat id
  (`infra/dns-edge.md` calls it non-optional) is **not implemented here** — nothing in this service
  limits requests per operator.
- **Concurrency is untested under load.** Optimistic concurrency comes from core's conditional
  UPDATE and is covered by core's own suite; this package never ran two competing writers.
