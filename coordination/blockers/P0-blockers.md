# P0 Blockers — Phase 1

Every item below is a **hard** blocker: it cannot be resolved by writing more code in this
environment, and it gates one or more phase gates. Each names exactly what is missing.
Per the directive: missing credentials are blockers, not permission to fabricate.

## B-01 — No server exists (blocks Gate 1, and therefore 2–5)
No `VPS_HOST`, no `VPS_ADMIN_USER`, no `VPS_SSH_KEY_PATH`, no provider account reachable from
this session. Consequence: nothing was provisioned, hardened, firewalled, deployed or
health-checked. `infra/` contains reviewable artifacts only.
**Operator action:** provision one Ubuntu LTS VPS (2 vCPU / 4 GB RAM / 80 GB is sufficient for
this topology), create the admin user, and record the host + key path.

## B-02 — Docker absent on the control machine (blocks local Gate 2 rehearsal)
Verified: `docker` and `docker compose` are not installed on this Mac. Consequence: Postgres,
LiteLLM, n8n and OpenClaw could not be started even locally, so no service-level health check
was performed anywhere.
**Operator action:** install Docker Desktop (or Colima) if a local rehearsal is wanted; it is
not required if the stack goes straight to the VPS.

## B-03 — Zero Chinese-provider API keys (blocks Gate 2 model health, Gate 3, all real model tests)
All of these env var NAMES are unset: `DEEPSEEK_API_KEY`, `DASHSCOPE_API_KEY`, `ZAI_API_KEY`,
`MOONSHOT_API_KEY`, `MINIMAX_API_KEY`, `QIANFAN_API_KEY`. Endpoint **reachability** was
confirmed unauthenticated (`api.deepseek.com` 401, `dashscope-intl.aliyuncs.com` 404,
`api.z.ai` 301, `api.moonshot.ai` 200, `api.minimax.io` 404) which proves DNS/TLS/HTTP only.
Consequence: no authenticated call, no measured latency, no verified rate limit, no live
fallback, no real cost figure.
**Operator action:** create accounts and keys for at least two providers (DeepSeek and one of
Qwen/GLM/Kimi is the cheapest useful pair) and load them as env vars on the host.

## B-04 — No Telegram bot token and no public webhook host (blocks Gate 3)
`TELEGRAM_BOT_TOKEN`, `TELEGRAM_WEBHOOK_SECRET`, `TELEGRAM_WEBHOOK_URL`,
`TELEGRAM_ALLOWED_USER_IDS` are all unset. Consequence: no webhook registered, no real message
sent or received. The allowlist **fails closed** — with an empty list the bot authorizes nobody.
**Operator action:** create the bot with @BotFather, generate a webhook secret, and supply your
own numeric Telegram user id as the sole initial allowlist entry.

## B-05 — OpenClaw and Hermes not installed (blocks Gate 2/3 worker checks)
Neither is present on this machine, and neither could be installed meaningfully without the
host from B-01. Consequence: the worker boundaries exist as interfaces with fakes; no delegated
task was executed by a real worker.

## B-06 — No coding worker and no scoped GitHub credential (blocks §17 Test 4)
No approved lightweight coding agent is installed and `GITHUB_SANDBOX_PAT` is unset. Team H was
therefore **not dispatched** — dispatching it would have produced a report with no executable
substance, which the directive forbids. This is a deliberate, recorded scope decision.

## B-07 — No backup destination and no encryption recipient (caps Gate 4)
`BACKUP_S3_*` and `BACKUP_ENCRYPTION_RECIPIENT` are unset, and `age`/`gpg` availability on the
target host is unverified. Consequence: the backup pipeline was exercised only against local
temp data; no encrypted artifact was uploaded and no real restore was performed.

## B-08 — No DNS or Cloudflare credentials (blocks public webhook exposure)
`CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ZONE_ID` are unset. DNS records are documented as a plan
requiring explicit approval. No DNS record was created or modified — per policy, DNS writes are
never performed autonomously.

## B-16 — Approval tokens could not travel in a Telegram button (seam defect, being closed)
Found by the Task Service engineer and reproduced directly: core minted a 64-hex-character token,
Telegram's `callback_data` is limited to 64 bytes total plus an action prefix, so the card **rejected**
a core-issued token while a 43-character base64url token fits at 47 bytes. Both packages were
individually correct and fully tested — the approval flow simply could not be joined. Decided as an
encoding change (D-0008): base64url, `TOKEN_BYTES` unchanged at 32, so entropy is identical.
Truncating hex was rejected outright. Being applied in core now, with a regression test deriving the
size budget from Telegram's limit so a return to hex fails the build instead of surfacing at runtime
as "the approval button does nothing".

## B-17 — `dispatcher.ControlRequest` carries no approval token
Team E's `ControlRequest` interface has no token field, so `control({kind: 'approve' | 'reject'})`
cannot be honoured. The task service deliberately exposes **no token-less decision path**, because
that would let anyone who reaches the port bypass the approval contract entirely; its adapter returns
an explicit refusal naming `POST /approvals/:id/decide` instead. Either Team E adds a token to the
interface, or the Telegram layer calls that endpoint directly. Refusing was the right call — the
alternative is a convenience hole in the one control that guards every consequential action.

## B-18 — Health checks assume one host for every component
`runHealthChecks` in `packages/reliability/` takes a single host for all components, so inside compose
the litellm, n8n and openclaw probes would resolve to `127.0.0.1` and report critical even when those
services are healthy. `.env.example` declares no per-component host name, and the task service
correctly refused to invent one. Consequence: `/health` is not meaningful inside the composed stack
until `HealthDeps` accepts per-component hosts.

## B-14 — UFW gives false assurance against published Docker ports (P0 security)
Found by Team B. Docker's DNAT rules are evaluated **before** UFW's filter rules, so
`ufw default deny incoming` does **not** block a published container port. Coolify's installer
publishes 8000, 6001 and 6002 — all admin surfaces, including a web terminal. An operator who
installs Coolify while trusting UFW has published their admin dashboard to the internet and will see
nothing wrong in `ufw status`. Mitigation via the `DOCKER-USER` chain is documented in
`infra/coolify.md` §5 with an off-tailnet verification step, `harden-server.sh` warns about it, and
`preflight-check.sh` detects regressions as `docker.ufw_bypass`.
**Operator action:** after the first deploy, verify port closure **from off the tailnet** — from a
phone on mobile data, not from the host and not from inside the tailnet. Do not accept
`ufw status` as evidence.

## B-15 — The task-service container entrypoint does not exist
`infra/docker/task-service.Dockerfile` runs `packages/gateway/server.ts`, which **does not exist** —
verified. Team B marked it `UNVERIFIED ENTRYPOINT TARGET` in a comment rather than inventing a path,
which is correct, but the consequence stands: the container will exit non-zero on first start. No
team owns an HTTP entry point for the task service, because Phase 1's service boundaries are
in-process function calls (see `coordination/interface-contracts/service-contracts.md`).
**Operator action:** this is a Phase 2 deliverable, not a config fix — the HTTP surface has to be
written. Until it exists, the `task-service` service in the compose file cannot start.

## B-12 — OpenClaw gateway port mismatch (would break the deployed stack silently)
Found by Team B while writing the compose file. The frozen `SERVICE_PORTS` contract says the
OpenClaw gateway listens on **8787**, but the image's default gateway port is **18789**, and it is
settable only through the config-file key `gateway.port` — not an environment variable. Unless the
mounted `openclaw.json` sets `gateway.port: 8787`, nothing on the internal network can reach
OpenClaw and its healthcheck fails. Recorded here because it is the kind of detail that surfaces as
a baffling outage twenty minutes into a first deploy.
**Now partially closed.** The compose file mounts a *named volume* rather than a repo file, so the
config cannot be shipped by the repository alone — something has to place it inside the volume.
`infra/openclaw/openclaw.template.json` sets `gateway.port: 8787`, and
`infra/openclaw/seed-config.sh` seeds it (idempotent, backs up before `--force`, validates the
template's JSON and port before it can reach the volume, and has a `--check` mode that exits 2 when
the port is wrong). The template deliberately sets **only that one key**, because it is the only
OpenClaw config key verified in this build — inventing names for workspace confinement, the tool
allowlist or session limits would produce a config that appears to enforce them and does not.
**Operator action:** run `bash infra/openclaw/seed-config.sh` on the host, then add the remaining
keys from OpenClaw's own configuration reference for the pinned version. The script refuses to run
without Docker rather than reporting success.

## B-13 — The stated cost envelope and the model hard stop are not both ceilings
Team B's costing shows infrastructure at ~$10-11/month against a $15 model hard stop, so worst-case
total is ~$26/month — outside the stated $10-20. Resolved by reading $10-20 as the **expected**
total (~$11-16) and $15 as a worst-case ceiling, with `BUDGET` left exactly as specified. If $20
must be a true ceiling, `MONTHLY_HARD_STOP_USD` has to drop to roughly 8. That is an operator
decision about risk appetite, so it is surfaced rather than decided here. Full reasoning in
`coordination/decisions/0007-cost-envelope-vs-hard-stop.md`; three options in `infra/DEPLOY.md` §16.
Note also that the compute price is **partially verified only** — the vendor renders prices
client-side, so it comes from a secondary source dated 2026-08-02.

## B-10 — **NARROWED, not closed.** The service layer is now async; two things remain
The port is done (D-0012). `packages/core`, `packages/reliability` and `packages/task-service` all
run on `AsyncSqlClient`, with the full suite green offline against an async SQLite adapter — so the
*port itself* is verified, which is the half I wrongly called unverifiable when I deferred it.

Two things still stand between this and Postgres:
1. **`PgClient` has never executed.** `pg` is deliberately not installed; the self-expiring
   `@ts-expect-error` remains. Real connection handling, transaction semantics under a real server,
   and `NUMERIC` precision are all unverified.
2. **`ApprovalLookup.findByTokenHash` in `packages/telegram` is declared synchronous**, so the
   in-process approval lookup could not be ported. That interface needs to go async before the
   Telegram layer can sit on a Postgres-backed store.

What the port did prove, with a positive control rather than an assertion: a naive "just add async"
version **destroys committed data**. Removing the FIFO mutex and the `AsyncLocalStorage` frame made
an unrelated rollback sweep away an outside committed write — the control produced `+ [] - ['outside']`,
both rows gone — and made a sibling transaction mistake itself for a nested one
(`no such savepoint: mk_sp_2`). `await` inside an open transaction yields the event loop, and a
SQLite transaction belongs to the *connection*, not the caller.

Also found and fixed during the port: **three dropped writes** caused by a code transformer that
inserted `await` into the comment above a call instead of onto the call. They passed their tests,
because the SQLite fast path runs synchronously — which is exactly what made them dangerous.

## B-09/B-10 original entry — the frozen SqlClient contract could not reach Postgres
Found by Team C while building the production adapter, and reported rather than worked around.
`SqlClient` was frozen with a **synchronous** signature because `node:sqlite` is synchronous.
`node-postgres` has no synchronous API and cannot have one without blocking the event loop, so the
Postgres adapter cannot implement the frozen interface. `AsyncSqlClient` has been added as the
production surface (additive, nothing broken), but **the service layer was not ported**, because
converting every method in `packages/core/` and `packages/reliability/` plus their whole test
suites would replace a well-tested SQLite path with an unverifiable async one while no Postgres
instance exists to test against.
Consequence: **the Phase 1 core runs on SQLite only.** Its guarantees are real but SQLite-scoped.
Moving to Postgres is a port, not a config change. Full reasoning and the rejected alternative are
in `coordination/decisions/0005-sqlclient-sync-async-split.md`.
**Operator action:** treat the async port as the first engineering task of Phase 2, executed
against a live Postgres with the existing test suites as the safety net.

## B-11 — pgvector provisioned but unused (caps memory to non-semantic retrieval)
`infra/docker-compose.yml` provisions `pgvector/pgvector:0.8.6-pg17` (digest verified against
Docker Hub), but the schema originally created only `pgcrypto` and `memory_records` had no
embedding column, so semantic retrieval was impossible. Being closed at the schema level; even
once closed, **no embedding has ever been generated and no vector query has ever run**, because no
embedding provider is reachable without provider credentials (B-03).

## B-09 — Postgres never executed (caps Gate 2 data claims)
`psql` is absent and no Postgres server was reachable. The production DDL, row-level-security
policies and audit-immutability grants in `packages/core/sql/` have **never been executed**. All
data-layer tests ran against SQLite via a documented dialect translation, which protects the
logic but does not prove the Postgres DDL applies cleanly.
**Operator action:** run the migration against the real Postgres as the first Gate 2 step.
