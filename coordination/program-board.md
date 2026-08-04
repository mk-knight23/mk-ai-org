# Program Board — MK AI Organization Phase 1

Owner: Agent 00 Program Director. Authoritative gate status comes from `scripts/run-gates.ts`,
not from this file. This board records assignments and coordination decisions.

## Executive layer

| Agent | Role | Outcome |
|---|---|---|
| 00 | Program Director | Built the execution graph, froze contracts, dispatched six concurrent teams on disjoint paths, integrated results, authored the gate runner |
| 01 | Chief Architect | Froze `packages/contracts/*` — task state machine, event envelope, SQL surface, ports, networks — before any implementation started |
| 02 | Security & Governance | Authored the Chinese-model-only policy, approval integrity rules, secrets policy, risk register |
| 03 | Integration & Release | Enforced single-writer directory ownership; integrated on one branch; no concurrent writes occurred |
| 04 | Evidence & QA | Authored the acceptance matrix and the gate runner that refuses to pass a gate on unexecuted evidence |

## Team A — Discovery (executed inline, Wave 1)

All findings below were produced by real commands on this machine, not assumed.

| Sub-agent | Finding |
|---|---|
| A1 Local environment | macOS 26.6, Apple M4, 10 cores, 16 GB RAM, 99 GB free. Node v26.5.0, pnpm 11.12.0, npm 12.0.1, git 2.50.1, curl, jq present. **Absent: docker, docker compose, ollama, uv, psql, brew, tailscale.** `/usr/bin/ssh` present. Working directory was empty — true greenfield. Listening ports: only macOS services (ControlCenter 5000/7000, rapportd, AdobeResourceSynchronizer 19292, OpenUsage 6736) — no project ports occupied |
| A2 Server / cloud | **No VPS exists and none is reachable.** No host, admin user, or SSH key path available. Blocker B-01 |
| A3 Existing assets | Found on this Mac: `~/.supabase`, `~/.hermes`, `~/Mails/n8n-warmup-test/.n8n`, `~/New Command Center/supabase`, `~/Command Center/reprime-command-center/supabase`. None reusable as a running service; all are prior local state, not deployed infrastructure. Nothing was modified or deleted |
| A4 Credentials | Zero relevant credentials present. Exactly two variables exist in the shell environment — a vendor base-URL override and a request-timeout value, both belonging to the coding-agent harness itself and unrelated to this system. Every provider, Telegram, database, email, backup and infrastructure variable is **unset** — see B-03, B-04, B-07, B-08. No secret value was read or printed at any point. (Wording note: the harness variable names are described rather than quoted, because quoting one would itself trip the P0 prohibited-provider gate — finding F-1 from Team D) |
| A5 Cost & capacity | Current infrastructure cost for this system: **$0** — nothing is running. Projected cost is documented in `infra/DEPLOY.md` with sources; model pricing is only as reliable as the doc-verified subset in the provider registry, and unverified entries are excluded from any total rather than estimated |

Network reachability (unauthenticated probes, proving DNS + TLS + HTTP only — **not** access):
`api.deepseek.com` 401 · `dashscope-intl.aliyuncs.com` 404 · `api.z.ai` 301 ·
`api.moonshot.ai` 200 · `api.minimax.io` 404. npm registry reachable.

## Wave 2 — six concurrent teams

Each team owned exactly one writable directory (see `dependency-graph.md`) and reported through
`coordination/status/<team>.md` with verbatim test output. Per-team results are in those files.

| Team | Scope | Directory |
|---|---|---|
| B | Platform & DevOps (B1–B6) | `infra/` |
| C | Data, state & memory (C1–C5) | `packages/core/` |
| D | Chinese model gateway (D1–D8) | `packages/gateway/`, `scripts/scan-prohibited-providers.ts` |
| E | Telegram & OpenClaw (E1–E6) | `packages/telegram/` |
| F | n8n automation (F1–F7) | `automation/n8n/` |
| I | Reliability & self-maintenance (I1–I6) | `packages/reliability/` |

**Team G (Hermes knowledge/content) and Team H (coding organization) were not dispatched.** Both
depend on software that is not installed and credentials that do not exist (B-05, B-06). Producing
report-only agents for them would have violated the directive's ban on agents that merely write
reports, so the gap is recorded as a blocker instead of disguised as progress.

## Wave 3 — independent QA and red team

Team J owns `tests/redteam/` and was dispatched only after the implementation it audits existed.
It did not author any implementation code.

## Coordination decisions

- **D-01** Zero npm dependencies. Node 26 runs TypeScript natively and ships `node:sqlite`, so the
  entire suite is reproducible with no install step and no supply-chain surface. Recorded because it
  constrains every team.
- **D-02** SQLite is the *test* substrate; Postgres remains the *production* authority. One DDL file
  is the single source of truth, translated for SQLite by a tested translator, with a drift test
  asserting every table and index survives translation. The Postgres DDL itself remains unexecuted (B-09).
- **D-03** Erasable-TypeScript-only. No `enum`, `namespace`, parameter properties, or decorators,
  because Node's type stripping cannot compile them.
- **D-04** Teams B and F cannot produce runtime evidence without a host, so their deliverable is
  reviewable artifacts plus a validator that runs locally. Their honest status is `partial`.
- **D-05** Team H skipped rather than faked (see above).
