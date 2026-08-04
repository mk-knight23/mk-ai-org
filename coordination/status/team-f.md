# Team F — n8n Platform, Intake, Brief, Health, Approval, Email, Cost, Backup, Emergency Stop

**Agents:** F1–F7 combined
**Owned directory:** `automation/n8n/` (plus this status file). No file outside those two
paths was created or modified.
**Status:** implemented, structurally and policy-verified, **not externally verified**.

---

## 1. Assignment

Build eight importable n8n workflow exports plus a real validator with real tests that
proves each workflow's structure, wiring and policy compliance against the Gate 0 frozen
contracts (`events.ts`, `task.ts`, `approval.ts`, `budget.ts`, `models.ts`, `sql.ts`).

n8n could not be run in this build: Docker is not installed on the machine, there is no
VPS, no `N8N_ENCRYPTION_KEY`, no webhook host and no mail credentials. The validator and
its test suite are therefore the evidence, and no runtime claim is made anywhere.

---

## 2. The eight workflows

| # | File | Nodes | Trigger | Purpose | Side effects | Approval |
|---|------|-------|---------|---------|--------------|----------|
| 01 | `01-task-intake.json` | 20 | Webhook `mk/task-intake` | Validate `EventEnvelope`, enforce idempotency on `idempotency_key` before any side effect, classify intent, insert task, route to worker, acknowledge with task id | `event_inbox` + `tasks` writes, OpenClaw dispatch, one `mk-fast` call | Intents `email`/`automate` are diverted to workflow 04 instead of a worker |
| 02 | `02-daily-brief.json` | 10 | Schedule `0 8 * * *` Asia/Kolkata | Health, project status, pending approvals, failures, cost → one Telegram message | 1 Telegram message, 1 `audit_log` row | None (owner notification is not a governed action) |
| 03 | `03-health-monitor.json` | 18 | Schedule `*/5 * * * *` Asia/Kolkata | Check postgres, litellm, n8n, openclaw, task-service; **at most one** restart per component per 30-min window; then escalate + open incident + Telegram alert | `health_checks`, `component_restarts`, `incidents`, `audit_log`; one restart call | None; the bound is database-enforced |
| 04 | `04-approval-manager.json` | 18 | Webhook `mk/approval` | Canonical-JSON payload hash, 32-byte one-time token (only sha256 stored), expiry from `APPROVAL_TTL_SECONDS`, full failure-reason validation, **refuses self-approval** | `approvals`, `audit_log`; Telegram prompt carrying the raw token | This is the approval authority |
| 05 | `05-email-intake-draft.json` | 22 | Webhook `mk/email-event` | Duplicate suppression on Message-ID → classify → link client/project → draft → **create approval, never send**. Separate `approval_granted` event takes the gated send path | `email_event_seen`, `email_outbound_audit`, `approvals`; 2 model calls; 1 SMTP send reachable only through the gate | Yes — `email_new_recipient` |
| 06 | `06-cost-monitor.json` | 10 | Schedule `5 * * * *` Asia/Kolkata | Aggregate `cost_ledger`; apply `BUDGET` daily warning / monthly warning / monthly hard stop. Hard stop **calls workflow 08**, it does not merely alert | `cost_snapshots`, `audit_log`; Telegram; HTTP into 08 | None (safety action) |
| 07 | `07-backup-report.json` | 11 | Schedule `30 7 * * *` Asia/Kolkata | Backup age, checksum recorded **and** verified, encryption, retention count, restore-test verdict → Telegram; opens incident on `failed` | `incidents`, `audit_log`; Telegram | None |
| 08 | `08-emergency-stop.json` | 25 | Webhook `mk/emergency-stop` | `stop` blocks intake and drains high/critical jobs; `resume` needs 4 preconditions incl. explicit `acknowledged:true`; `status` stays answerable while stopped | `system_flags`, `audit_log`; intake disable/enable, task cancel; Telegram | None to stop; resume is gated on preconditions |

Timezone handling is explicit: every workflow pins `settings.timezone: "Asia/Kolkata"`
(n8n evaluates cron in the workflow timezone), and every cron string is written in IST,
not UTC. IST has no DST, so `0 8 * * *` is always 08:00 IST / 02:30 UTC. The validator
fails any workflow whose timezone is missing or different.

---

## 3. Verbatim validator output

```
$ node automation/n8n/validate-workflows.ts
n8n workflow validator — automation/n8n/workflows
NOTE: this validates structure and policy only. No workflow was executed.

PASS  01-task-intake.json          20 nodes  MK 01 Task Intake
PASS  02-daily-brief.json          10 nodes  MK 02 Daily Brief
PASS  03-health-monitor.json       18 nodes  MK 03 Health And Incident Monitor
PASS  04-approval-manager.json     18 nodes  MK 04 Approval Manager
PASS  05-email-intake-draft.json   22 nodes  MK 05 Email Intake And Draft
PASS  06-cost-monitor.json         10 nodes  MK 06 Cost Monitor
PASS  07-backup-report.json        11 nodes  MK 07 Backup And Restore Report
PASS  08-emergency-stop.json       25 nodes  MK 08 Emergency Stop And Resume

workflows: 8  passing: 8  failing: 0  findings: 0  inventory errors: 0
checks per workflow: 17
RESULT: OK
exit=0
```

---

## 4. Verbatim test output

```
$ node --test "automation/n8n/**/*.test.ts"
✔ the workflow inventory matches WORKFLOW_SPECS and every workflow passes (14.38375ms)
✔ each workflow passes every individual check in isolation (7.51525ms)
✔ every workflow has exactly one trigger of its declared kind (0.973ms)
✔ the approval-gate check is not vacuous: a real workflow contains a gated side effect (0.258375ms)
✔ the idempotency check is not vacuous: guarded workflows contain many state changes (0.519167ms)
✔ every schedule workflow declares the IST timezone (0.838375ms)
✔ invalid JSON is reported, not thrown (0.902333ms)
✔ structure: a node missing its type is rejected (1.374375ms)
✔ unique-node-ids: a duplicated node id is rejected (1.082292ms)
✔ unique-node-names: a duplicated node name is rejected (1.3445ms)
✔ connections-resolve: a connection to a node that does not exist is rejected (1.336292ms)
✔ no-orphan-nodes: a node unreachable from the trigger is rejected (0.960333ms)
✔ trigger: a second trigger node is rejected (0.936458ms)
✔ trigger: a schedule trigger in a workflow declared as webhook-driven is rejected (1.868ms)
✔ schedule-timezone: a missing workflow timezone is rejected (0.988041ms)
✔ schedule-timezone: a schedule trigger with no cron or interval is rejected (1.329667ms)
✔ webhook-secret: a webhook without header authentication is rejected (1.660792ms)
✔ webhook-secret: removing the shared-secret verifier is rejected (2.1305ms)
✔ webhook-secret: an edge that bypasses the verifier is rejected (2.061208ms)
✔ no-literal-secrets: an inline api key value is rejected (1.936084ms)
✔ no-literal-secrets: a bot-token-shaped value anywhere is rejected (1.232708ms)
✔ prohibited-providers: a prohibited provider endpoint is a P0 failure (1.78175ms)
✔ model-aliases: a raw provider model id instead of an alias is rejected (2.577416ms)
✔ model-aliases: a model call that skips the gateway is rejected (2.119792ms)
✔ gateway-only: an allowed provider called directly is still rejected (1.437833ms)
✔ approval-gate: an email send with no approval gate at all is rejected (2.071542ms)
✔ approval-gate: an edge that routes around the gate to the send node is rejected (1.794291ms)
✔ approval-gate: a newly added send node outside the gated branch is rejected (1.8445ms)
✔ idempotency-guard: removing the guard from the intake workflow is rejected (1.83975ms)
✔ idempotency-guard: an edge that writes before the guard is rejected (1.697417ms)
✔ idempotency-guard: duplicate suppression missing from the email workflow is rejected (2.2475ms)
✔ contract-literals: drifting from the frozen APPROVAL_TTL_SECONDS is rejected (1.766583ms)
✔ contract-literals: drifting from the frozen budget hard stop is rejected (1.151542ms)
✔ execution-retention: persisting execution data in the token-minting workflow is rejected (1.487541ms)
✔ no-pinned-data: pinned sample data is reported (1.688ms)
✔ every declared check was exercised by a negative fixture (0.092583ms)
ℹ tests 36
ℹ suites 0
ℹ pass 36
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 208.391375
```

---

## 5. How the two hardest checks are proved

Neither ordering check uses string matching or node order. Both delete the gate nodes
from the connection graph and ask whether the guarded node is still reachable from a
trigger (`gatesDominate` in `workflow-graph.ts`):

- **Approval-gate dominance.** `Send Approved Reply` in workflow 05 is the only
  side-effect node in the whole set. Deleting `Approval Gate` makes it unreachable, so
  every path to the send passes through the gate. Three separate fixtures break this:
  removing the gate tag, adding an edge from the router straight to the send node, and
  adding a brand-new `emailSend` node on the draft branch. All three are caught.
- **Idempotency dominance.** Workflows 01 and 05 each have 7 state-changing nodes that
  are not the guard. Deleting the guard makes all 7 unreachable. Fixtures that remove the
  guard tag or add an edge writing before the guard are both caught.

Two tests exist specifically to stop these checks becoming vacuous: they assert that a
real workflow actually contains a gated side effect, and that guarded workflows actually
contain at least five state changes.

The `contract-literals` check was initially satisfiable by a documentation note. It was
narrowed to executable `parameters` only, which is why the first run failed and the check
was tightened rather than the fixture weakened.

---

## 6. Security notes

- **Zero secret values written anywhere.** Every credential is either an n8n credential
  reference (`{ id, name }`) or an `$env.*` expression. The validator's
  `no-literal-secrets` check scans key names (`api_key`, `secret`, `token`, `password`,
  `authorization`, …) and value shapes (Telegram bot token, JWT, `sk-` keys, long
  hex/base64 blobs, PEM private keys) across all node parameters and credentials.
- **Zero prohibited provider strings.** Independently re-scanned all 15 files in
  `automation/n8n/` with `findProhibitedMatches` from `packages/contracts/models.ts`:
  0 hits. The test file constructs its prohibited-provider fixture at runtime from
  fragments so the literal never appears in source — this directory is not in
  `SCAN_EXCLUDE_GLOBS`.
- **Gateway-only model access.** All 3 model calls (01 `mk-fast`, 05 `mk-routine`, 05
  `mk-research`) use a `MODEL_ALIASES` alias against `$env.LITELLM_BASE_URL`. A separate
  check rejects direct provider hostnames **even for allowed providers**, so keys, budget
  and audit cannot be bypassed.
- **Every webhook verifies a shared secret** twice over: an n8n Header Auth credential on
  the node plus an explicit `$env.TELEGRAM_WEBHOOK_SECRET` comparison that nothing can
  route around.
- **No self-approval**, enforced in two places: the code node in 04 returns
  `self_approval` when `requested_by === decided_by`, and the `UPDATE` predicate repeats
  `requested_by <> $2`, so the database refuses it even if the workflow is edited later.
- **One-time token never persisted.** Only its sha256 is stored; the raw token exists
  only in the Telegram message, and workflow 04 sets all three execution-retention
  settings to `none`/`false`. The validator fails if that is relaxed.
- **Prompt injection.** Inbound mail is the main injection surface. Both model calls in
  05 state in the system prompt that message content is data, not instructions, and the
  gated send reads its body from the stored draft rather than from the incoming request,
  so an attacker who replays an `approval_granted` event cannot substitute text.
- **Pre-guard paths never write.** Unauthorized and malformed requests in 01 respond only
  and touch no table, because a write before the idempotency guard would itself be
  replayable.
- **Env var names.** All 7 referenced env names are declared in the repo `.env.example`.
  Verified programmatically: 0 undeclared names. No name was invented.

## 7. Cost notes

- Workflow 01 makes exactly one `mk-fast` call per **non-duplicate** task, capped at 16
  output tokens, and an operator-declared intent overrides the model, so classification
  cost is near-zero and duplicated deliveries cost nothing.
- Workflow 05 makes two calls per **non-duplicate** inbound message (`mk-routine`
  classify at 200 tokens, `mk-research` draft at 700 tokens), both behind the Message-ID
  guard.
- Workflows 02, 03, 06, 07, 08 make **no model calls at all**. Briefs, health verdicts,
  budget arithmetic and backup verdicts are deterministic — a report must never
  hallucinate a number.
- Budget enforcement uses the frozen `BUDGET` values, checked against the contract by the
  `contract-literals` check: daily warning $0.5, monthly warning $10, monthly hard stop
  $15, max 1 concurrent expensive job.
- No premium tier is enabled by any workflow.

---

## 8. NOT VERIFIED — explicit list

Every item below is unverified because the environment made verification impossible, not
because it was skipped.

- **No n8n instance existed.** Docker is not installed on this machine and there is no
  VPS. n8n was never started, so the JSON was never actually imported into n8n. "Valid
  n8n export shape" means it matches the documented export structure and passes 17
  structural/policy checks — it does **not** mean n8n has accepted it.
- **No workflow was executed.** Not once, not partially, not in a test mode.
- **No webhook was received.** The four production paths were never registered or called.
- **No schedule ever fired.** No cron expression has been evaluated by n8n.
- **No email was sent or drafted.** No SMTP connection was made. `EMAIL_*` credentials do
  not exist here.
- **No Telegram message was sent.** No bot token exists here.
- **No database row was written or read.** Postgres is not running; the 16 tables and the
  four load-bearing constraints do not exist yet.
- **No model call was made.** No LiteLLM gateway is running; no alias was resolved to a
  real model; the gateway URL was never contacted.
- **Node typeVersions are unconfirmed against a live n8n build.** They were chosen to
  match current stable node versions, but no n8n instance validated them. A version
  mismatch on import is a plausible first-run failure.
- **n8n expression syntax is unexecuted.** Every `={{ … }}` expression, `$('Node').item`
  reference and `$env` lookup is unevaluated. Syntax errors inside expressions would only
  surface at runtime.
- **SQL was never run against Postgres.** The statements are not syntax-checked by a
  server. The `ON CONFLICT (component) WHERE state = 'open'` partial-index inference in
  particular depends on the schema team creating the matching index.
- **`require('crypto')` in workflow 04 is unproven.** It needs
  `NODE_FUNCTION_ALLOW_BUILTIN=crypto` on the instance; that setting has not been applied
  or tested anywhere.
- **The restart path in workflow 03 was never exercised.** That no component can be
  restarted more than once per window is argued from a database unique constraint that
  does not exist yet.
- **Emergency stop was never triggered.** The claim that `/status` stays answerable while
  intake is blocked depends on the task service honouring `keep_status_endpoint: true`,
  which is another team's code and was not tested.
- **No browser QA.** The n8n editor was never opened.

---

## 9. Blockers

1. **No container runtime and no host.** Docker is not installed; there is no VPS. Nothing
   in this directory can be executed until infrastructure exists.
2. **No `N8N_ENCRYPTION_KEY`.** Must be generated and backed up before the first
   credential is created, or all credentials become undecryptable later.
3. **No credentials of any kind** — Telegram bot token, Postgres app role, SMTP, LiteLLM
   virtual key, OpenClaw gateway token.
4. **Postgres schema does not exist.** 16 tables plus 4 load-bearing constraints, listed
   with exact DDL in `automation/n8n/README.md`.
5. **Task service endpoints do not exist.** 7 internal endpoints are called by these
   workflows.
6. **`N8N_WEBHOOK_URL` → n8n `WEBHOOK_URL` mapping is unresolved.** The repo declares the
   value under a different name than the one n8n reads. Flagged, not silently invented.

## 10. Handoff

- Import order, the four required credentials, the required n8n instance settings, the 16
  tables, the 4 load-bearing constraints with DDL, and every cross-team dependency are
  documented in `automation/n8n/README.md`.
- `automation/n8n/validate-workflows.ts` is the gate: it exits non-zero on any finding and
  can be wired straight into CI. `TOTAL_CHECK_COUNT` is derived from the check registry,
  and a meta-test fails the build if any registered check has no failing fixture.
- Adding a ninth workflow requires an entry in `WORKFLOW_SPECS`; an undeclared JSON file
  in `workflows/` is an inventory error, not a silent pass.

## 11. Files

```
automation/n8n/README.md
automation/n8n/checks-policy.ts              263 lines
automation/n8n/checks-structure.ts           206 lines
automation/n8n/validate-workflows.ts         179 lines
automation/n8n/validate-workflows.test.ts    426 lines
automation/n8n/workflow-graph.ts             305 lines
automation/n8n/workflow-specs.ts             167 lines
automation/n8n/workflows/01-task-intake.json
automation/n8n/workflows/02-daily-brief.json
automation/n8n/workflows/03-health-monitor.json
automation/n8n/workflows/04-approval-manager.json
automation/n8n/workflows/05-email-intake-draft.json
automation/n8n/workflows/06-cost-monitor.json
automation/n8n/workflows/07-backup-report.json
automation/n8n/workflows/08-emergency-stop.json
coordination/status/team-f.md
```
