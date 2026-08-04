# Acceptance Matrix — Phase 1

Owner: Agent 04 Evidence and QA Director. Frozen at Gate 0, before implementation was judged.

Verification classes used throughout this repo. Nothing may be described with a stronger class than it earned:

| Class | Meaning |
|---|---|
| `unit` | Deterministic test in this repo, executed by `node --test`, evidence = real runner output |
| `structural` | A file/graph was parsed and asserted against rules; no execution of the runtime it describes |
| `local-run` | A script actually executed on this Mac against temp data |
| `reachability` | Unauthenticated network probe proving DNS + TLS + HTTP liveness only |
| `staging` | Executed against a deployed staging host — **requires a VPS that does not exist yet** |
| `production` | Executed against production — **requires a VPS that does not exist yet** |
| `blocked` | Cannot be attempted in this environment; the reason is a named missing credential or absent host |

## Directive §17 — the ten end-to-end scenarios

| # | Scenario | Highest class achievable **here** | Why capped |
|---|---|---|---|
| 1 | Research task via Telegram | `unit` on parse→route→task-state; `blocked` end-to-end | no `TELEGRAM_BOT_TOKEN`, no provider key, no public webhook host |
| 2 | Content drafts, no auto-publish | `unit` on approval-gate enforcement; `blocked` end-to-end | same |
| 3 | Email intake → draft → approve → exactly-once send | `unit` + `structural`; `blocked` end-to-end | no IMAP/SMTP credentials |
| 4 | Coding worker sandbox branch + PR | `blocked` | no coding-worker binary, no scoped `GITHUB_SANDBOX_PAT` |
| 5 | Provider failure → Chinese-only fallback | `unit` (breaker + fallback table, fakes); `blocked` live | cannot induce a real provider outage without keys |
| 6 | Restart recovery, no duplicated external action | `unit` (durable state reopened after close) | container restart needs Docker |
| 7 | Security: unknown user, injection, secrets, traversal, self-approval | `unit` — this one is genuinely covered | — |
| 8 | Cost: oversized task, iteration limit, hard stop, premium disabled | `unit` — covered against the frozen budget contract | real spend needs real calls |
| 9 | Backup → checksum → isolated restore → health | `local-run` on the tar/checksum/manifest path; `blocked` for Postgres restore | no Postgres, no backup destination |
| 10 | Emergency stop and controlled resume | `unit` (durable flag survives restart) | live stop needs running services |

## Directive §19 — completion criteria, honestly scored

| Criterion | Status | Evidence class |
|---|---|---|
| VPS runs independently of the Mac | **NOT MET** | `blocked` — no VPS exists |
| Telegram is the working command center | **NOT MET** (logic built and tested) | `unit` |
| OpenClaw operational | **NOT MET** | `blocked` — not installed |
| n8n operational | **NOT MET** (8 workflows authored + validated structurally) | `structural` |
| LiteLLM operational | **NOT MET** (config generated, no gateway running) | `structural` |
| ≥2 Chinese providers tested | **NOT MET** | `reachability` only — no authenticated call |
| Chinese-only fallback verified | **PARTIAL** | `unit` — table + breaker verified, live untested |
| Hermes completes a delegated task | **NOT MET** | `blocked` |
| Coding worker sandbox task | **NOT MET** | `blocked` |
| Email draft flow | **PARTIAL** | `structural` |
| Approval flow | **PARTIAL — logic complete** | `unit` |
| Persistent task state | **PARTIAL — logic complete, SQLite only** | `unit` — see B-10: the frozen `SqlClient` is synchronous and cannot reach Postgres |
| Cost tracking | **PARTIAL — ledger + estimator** | `unit` |
| Hard budgets | **PARTIAL — enforced in code** | `unit` |
| Emergency stop | **PARTIAL — durable flag** | `unit` |
| Restart recovery | **PARTIAL — state survives reopen** | `unit` |
| Backup and restore | **PARTIAL — scripts + local dry run** | `local-run` |
| Update staging and rollback | **PARTIAL — pipeline logic only** | `unit` |
| No secret committed | **MET** | `local-run` — `scripts/scan-secrets.ts` exit 0 |
| No prohibited model configured | **MET** | `local-run` — `scripts/scan-prohibited-providers.ts` exit 0 |
| Monthly cost ≈ $10–20 | **NOT MET** | `blocked` — nothing is running, nothing is billed |
| Every claim has evidence | **MET for claims made** | this matrix + `coordination/evidence-index.md` |

## Rejection rules the QA Director applies

1. "The container starts" is not a passing service check.
2. "The code is written" is not a passing behaviour check.
3. A test that cannot fail proves nothing — every validator must be shown catching a planted violation.
4. An unverified price or model id must be `null` + `unverified`, never a plausible guess.
5. `staging`/`production` claims are rejected outright while no host exists.
