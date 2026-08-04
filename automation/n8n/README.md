# n8n Platform — MK AI Organization, Phase 1

## Status: nothing here has been executed

**No workflow in this directory has ever been run.** There is no n8n instance in this
build: Docker is not installed on the build machine, there is no VPS, no
`N8N_ENCRYPTION_KEY`, no public webhook host and no mail credentials. Therefore:

- no webhook has been received
- no Telegram message has been sent
- no email has been drafted or sent
- no database row has been written
- no model call has been made
- no schedule has ever fired

What **is** verified is the structure, wiring, ordering and policy compliance of the
eight JSON exports, proved by `validate-workflows.ts` and its test suite. Treat the
workflows as **implemented but not externally verified** until they have been imported
into a real n8n instance and exercised end to end.

```bash
# structural + policy validation (exit 1 on any finding)
node automation/n8n/validate-workflows.ts

# the tests that prove each check can actually fail
node --test "automation/n8n/**/*.test.ts"
```

---

## The eight workflows

| # | File | Trigger | Purpose | Side effects | Approval required |
|---|------|---------|---------|--------------|-------------------|
| 01 | `01-task-intake.json` | Webhook `POST /webhook/mk/task-intake` | Validate an `EventEnvelope`, enforce idempotency, classify intent, create the task, dispatch to the right worker, acknowledge with a task id | Postgres writes (`event_inbox`, `tasks`); worker dispatch to OpenClaw; one `mk-fast` model call | No approval to intake. Intents `email` and `automate` (`APPROVAL_REQUIRED_INTENTS`) are routed to workflow 04 instead of a worker |
| 02 | `02-daily-brief.json` | Schedule `0 8 * * *` (Asia/Kolkata) | System health, project status, pending approvals, failures and cost in one Telegram message | One Telegram message to the operator; one `audit_log` row | None. Notifying the owner is not in `ACTIONS_REQUIRING_APPROVAL` |
| 03 | `03-health-monitor.json` | Schedule `*/5 * * * *` (Asia/Kolkata) | Check postgres, litellm, n8n, openclaw, task-service. **At most one** restart per component per 30-minute window, then escalate and open an incident | `health_checks` / `component_restarts` / `incidents` / `audit_log` writes; one restart call per window; Telegram alert | None. The restart is bounded by a database-enforced budget, and n8n never restarts itself |
| 04 | `04-approval-manager.json` | Webhook `POST /webhook/mk/approval` | Create an approval bound to a canonical payload hash with a 32-byte one-time token and a 900s expiry; validate a decision against every `APPROVAL_FAILURE_REASONS` case; **refuse self-approval** | `approvals` / `audit_log` writes; Telegram prompt carrying the raw token | This **is** the approval authority. Requester must differ from decider, enforced in code *and* in the `UPDATE` predicate |
| 05 | `05-email-intake-draft.json` | Webhook `POST /webhook/mk/email-event` | `inbox_message` → suppress duplicates on Message-ID → classify → link client/project → draft reply → **create an approval, never send**. A separate `approval_granted` event takes the gated send path | `email_event_seen` / `email_outbound_audit` / `approvals` writes; two model calls; **one SMTP send, reachable only through the approval gate** | Yes. `email_new_recipient`. The draft branch has no send node at all; the send branch is dominated by `Approval Gate` and consumes the approval before sending |
| 06 | `06-cost-monitor.json` | Schedule `5 * * * *` (Asia/Kolkata) | Aggregate `cost_ledger`, apply `BUDGET` daily warning / monthly warning / monthly hard stop. On hard stop it **calls workflow 08**, it does not merely alert | `cost_snapshots` / `audit_log` writes; Telegram alert; HTTP call into workflow 08 | None. The hard stop is a safety action; blocking spend must never wait on a human |
| 07 | `07-backup-report.json` | Schedule `30 7 * * *` (Asia/Kolkata) | Backup freshness, checksum recorded **and** verified, encryption, retention count, restore-test verdict → Telegram. Opens an incident on a `failed` verdict | `incidents` / `audit_log` writes; Telegram message | None |
| 08 | `08-emergency-stop.json` | Webhook `POST /webhook/mk/emergency-stop` | `stop`: set the flag, block new intake, drain high/critical in-flight jobs. `resume`: only with no open incidents, no risky job running, month spend under the hard stop and an explicit `acknowledged:true`. `status`: always answerable | `system_flags` / `audit_log` writes; intake enable/disable and task cancel calls; Telegram alert | None to stop. Resume requires four preconditions including explicit operator acknowledgement |

Read the `notes` field on each node: every policy decision is documented at the node
that implements it.

### Machine-readable policy tags

The validator reads these markers from each node's n8n note, then proves the ordering
by walking the connection graph:

| Tag | Meaning | Proved by |
|-----|---------|-----------|
| `mk:trigger` | The single entry point | exactly-one-trigger check |
| `mk:secret-verify` | Compares a request header against a shared secret | nothing else downstream of the webhook is reachable if this node is deleted from the graph |
| `mk:idempotency-guard` | Single `INSERT … ON CONFLICT DO NOTHING RETURNING` | every state-changing node becomes unreachable if this node is deleted |
| `mk:approval-gate` | Verifies a live, matching, non-self approval | every side-effect node becomes unreachable if this node is deleted |
| `mk:model-call` | Calls a model through the gateway | alias must be in `MODEL_ALIASES`, URL must be the gateway |

---

## Import order

1. **Set `N8N_ENCRYPTION_KEY` before anything else.** n8n encrypts stored credentials
   with it. Setting or changing it after credentials exist makes every stored
   credential undecryptable, and there is no recovery.
2. **Create the four credentials below first, using the exact ids and names.** The JSON
   exports reference credentials by `{ id, name }`. Importing workflows before the
   credentials exist leaves every node with an unresolved credential.
3. Import each workflow: n8n UI → *Workflows* → *Import from File*, or
   `n8n import:workflow --separate --input=automation/n8n/workflows`.
4. Leave every workflow **inactive**. Activate one at a time and confirm behaviour
   before moving on. Suggested order: 08 (so you can stop everything), then 03, 02, 07,
   06, 04, 01, 05.
5. Register the four production webhook paths with their callers only after the
   shared-secret credential is in place.

### Required credentials

| n8n credential id | n8n credential name | n8n credential type | Built from these `.env.example` names |
|---|---|---|---|
| `mk-n8n-webhook-secret` | MK n8n Webhook Shared Secret | Header Auth | `TELEGRAM_WEBHOOK_SECRET` — header name `X-MK-Webhook-Secret`, value the same secret the expressions compare against |
| `mk-postgres-app` | MK Postgres App Role | Postgres | `DATABASE_URL`, `DATABASE_APP_ROLE` — the least-privilege app role, never the superuser or the Supabase service role |
| `mk-telegram-bot` | MK Telegram Bot | Telegram API | `TELEGRAM_BOT_TOKEN` |
| `mk-smtp` | MK Outbound SMTP | SMTP | `EMAIL_SMTP_HOST`, `EMAIL_SMTP_USER`, `EMAIL_SMTP_PASSWORD`, `EMAIL_FROM_ADDRESS` |

### Environment variable names the expressions read at runtime

Every one of these is declared in the repo's `.env.example`. No workflow contains a
secret value; the validator fails the build if one appears.

| Name | Used by |
|---|---|
| `TELEGRAM_WEBHOOK_SECRET` | shared-secret comparison in 01, 04, 05, 08; outbound `X-MK-Webhook-Secret` header in 01, 03, 05, 06, 08 |
| `TELEGRAM_ALLOWED_USER_IDS` | operator allow-list in 04 and 08; brief/alert recipient in 02, 03, 06, 07, 08 |
| `LITELLM_BASE_URL` | gateway base URL for every model call (01, 05) |
| `LITELLM_VKEY_N8N` | the n8n-scoped LiteLLM virtual key; workers never see provider keys |
| `OPENCLAW_GATEWAY_TOKEN` | worker dispatch in 01 |
| `EMAIL_FROM_ADDRESS` | sender and reply-to on the gated send in 05 |
| `N8N_WEBHOOK_URL` | 06 calls workflow 08 through the production webhook base |

`TELEGRAM_ALLOWED_USER_IDS` empty means the bot authorises nobody. That is deliberate
fail-closed behaviour, not a bug.

### Required n8n instance settings

These use **n8n's own** variable names, which are not all the same as this repo's
`.env.example` names — mapping them is an infrastructure task owned by another team
(see *Dependencies* below).

| Setting | Required value | Why |
|---|---|---|
| `N8N_ENCRYPTION_KEY` | set once, backed up separately | credential encryption; rotating it destroys stored credentials |
| `NODE_FUNCTION_ALLOW_BUILTIN` | must include `crypto` | workflow 04 uses `require('crypto')` for sha256, `randomBytes` and `timingSafeEqual` |
| `N8N_BLOCK_ENV_ACCESS_IN_NODE` | `false` | expressions read `$env.*`; with env access blocked every shared-secret comparison silently evaluates to undefined |
| `GENERIC_TIMEZONE` | `Asia/Kolkata` | instance default. Each workflow also pins `settings.timezone`, so a misconfigured host cannot shift a cron |
| `WEBHOOK_URL` | the public HTTPS base for `/webhook/*` only | production webhook URLs. This repo declares the value under the name `N8N_WEBHOOK_URL` |
| `N8N_HOST` | the private hostname | editor/admin host |
| `N8N_BASIC_AUTH_USER` / `N8N_BASIC_AUTH_PASSWORD` | set | editor authentication |
| `EXECUTIONS_DATA_PRUNE` | `true` | execution retention |
| `EXECUTIONS_DATA_MAX_AGE` | bounded (e.g. 168 hours) | executions carry task text and drafted email bodies; unbounded retention is an unbounded data-leak surface |
| `N8N_DIAGNOSTICS_ENABLED` | `false` | no telemetry off-box |

**Network posture.** Bind the editor/admin interface to the private interface or
Tailscale only. Expose **only** `/webhook/*` publicly. n8n sits on the `mk-internal`
Docker network (`NETWORKS.internal`) with the reverse proxy on `mk-edge`; the internal
hostnames the workflows call (`mk-postgres`, `mk-litellm`, `mk-openclaw`,
`mk-task-service`) must not be routable from outside.

**Execution retention exception.** Workflow 04 sets `saveDataSuccessExecution`,
`saveDataErrorExecution` and `saveExecutionProgress` so that **nothing** is retained: it
handles a raw one-time approval token, which must exist only in the Telegram message.
The validator enforces this and fails if it is relaxed.

---

## Database objects the workflows expect

The schema is owned by another team. These tables are read or written by the workflows:

`approvals`, `audit_log`, `backups`, `clients`, `component_restarts`, `cost_ledger`,
`cost_snapshots`, `email_event_seen`, `email_outbound_audit`, `event_inbox`,
`health_checks`, `incidents`, `projects`, `restore_tests`, `system_flags`, `tasks`.

Four constraints are **load-bearing** — the idempotency and bounded-restart guarantees
are enforced by the database, not by workflow logic. Without them the guards silently
stop working:

```sql
-- 01: replaying an envelope must be a no-op
ALTER TABLE event_inbox ADD CONSTRAINT event_inbox_idempotency_key_key UNIQUE (idempotency_key);

-- 03: at most one restart attempt per component per 30-minute window
ALTER TABLE component_restarts ADD CONSTRAINT component_restarts_window_key UNIQUE (component, window_start);

-- 03 and 07: one open incident per component
CREATE UNIQUE INDEX incidents_one_open_per_component ON incidents (component) WHERE state = 'open';

-- 05: one draft and one send per inbound Message-ID
ALTER TABLE email_event_seen ADD CONSTRAINT email_event_seen_message_action_key UNIQUE (message_id, action_kind);
```

`system_flags` is a single-row table keyed `id = 1`; workflow 08 upserts on that key so a
repeated stop is idempotent.

`audit_log` is append-only. No workflow issues `UPDATE` or `DELETE` against it, and the
app role should not be granted those privileges.

---

## What the validator proves

`validate-workflows.ts` runs 17 checks per workflow. The two that matter most are proved
by graph dominance — deleting the gate nodes and asking whether the guarded node is
still reachable from a trigger — not by reading node order or matching names:

1. valid JSON, unique node ids, unique node names
2. every `connections` reference resolves to a real node
3. no orphans: every node is reachable from the trigger
4. exactly one trigger, of the kind the workflow's purpose requires
5. schedule workflows declare an IANA timezone and a cron expression or interval
6. every webhook requires header auth **and** a `mk:secret-verify` node that nothing can bypass
7. no literal secrets: no `api_key: "…"`, no bot-token/JWT/`sk-`/long-blob shapes, no PEM keys
8. no prohibited provider markers (applies `findProhibitedMatches` from the frozen contract)
9. every model call uses a `MODEL_ALIASES` alias and targets the LiteLLM gateway
10. no direct provider hostname, **including allowed providers** — the gateway is the only path
11. every side-effect node is dominated by an approval gate
12. in the intake and email workflows, every state-changing node is dominated by the idempotency guard
13. frozen contract values (`APPROVAL_TTL_SECONDS`, `TOKEN_BYTES`, the three `BUDGET` thresholds) appear in executable parameters, not just in comments
14. the token-minting workflow retains no execution data
15. `pinData` is empty so an imported workflow never runs against frozen sample data

`validate-workflows.test.ts` tests both directions. Every real workflow passes every
check, and every check has at least one fixture that makes it fail — an orphan node, a
duplicated id, a planted literal secret, a planted prohibited provider, an email send
with the gate removed, an edge routing around the gate, a write placed before the
idempotency guard, and contract drift. The final test asserts that **every** check in
the registry was exercised by a failing fixture, so a check that cannot fail breaks the
build.

---

## Dependencies on other teams

- **Postgres schema**: the 16 tables and the four load-bearing constraints above.
- **Infrastructure**: n8n container, `N8N_ENCRYPTION_KEY`, `NODE_FUNCTION_ALLOW_BUILTIN=crypto`,
  `N8N_BLOCK_ENV_ACCESS_IN_NODE=false`, the `N8N_WEBHOOK_URL` → n8n `WEBHOOK_URL` mapping,
  private admin binding, and the `mk-edge` / `mk-internal` networks.
- **Task service** (`mk-task-service:8080`): `/approvals`, `/healthz`,
  `/internal/health/postgres`, `/internal/components/restart`, `/internal/tasks/cancel`,
  `/internal/intake/disable`, `/internal/intake/enable`. It must keep answering `/status`
  while intake is blocked — workflow 08 sends `keep_status_endpoint: true` and relies on it.
- **LiteLLM gateway** (`mk-litellm:4000`): the `MODEL_ALIASES` aliases used here are
  `mk-fast`, `mk-routine`, `mk-research`, `mk-code`, `mk-code-fallback`, plus a
  `/health/liveliness` endpoint for workflow 03.
- **OpenClaw gateway** (`mk-openclaw:8787`): `POST /v1/jobs`, `GET /healthz`.
- **Telegram layer**: sends the intake, approval, email and emergency-control webhooks
  with the `X-MK-Webhook-Secret` header, and owns the `approval_granted` event that
  drives the gated send in workflow 05.
