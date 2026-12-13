![mk-ai-org — project banner](assets/banner.svg)

# MK AI Organization — Phase 1

A low-maintenance, server-hosted AI organization powered **exclusively by Chinese models**,
controlled primarily through Telegram.

> **Read this first.** This repository is Phase 1 *core software*, verified by tests on a
> developer machine. **Nothing here is deployed.** There is no server, no running container, no
> registered Telegram webhook, and no authenticated model call anywhere in this build. Status per
> criterion is in [`coordination/acceptance-matrix.md`](coordination/acceptance-matrix.md);
> the reasons are in [`coordination/blockers/P0-blockers.md`](coordination/blockers/P0-blockers.md).
> Claims are capped by evidence class — `unit`, `structural`, `local-run`, `reachability`,
> `staging`, `production`, `blocked` — and no claim in this repo exceeds what was executed.

## Layout

```
packages/contracts/    Frozen Gate 0 contracts. Task state machine, model policy, approvals,
                       events, budget, SQL surface. Changing these requires a decision record.
packages/core/         Authoritative state: deterministic transitions, approvals, memory, migrations
packages/gateway/      Chinese-model gateway: provider registry, alias routes, LiteLLM config, cost
packages/telegram/     Command center: auth, command parsing, routing, approval cards, webhook
packages/reliability/  Breaker, retry, dead letters, health, budget guard, emergency stop, rollback
automation/n8n/        Eight importable workflows + a structural validator with real tests
infra/                 Compose topology, hardening, Tailscale, backup/restore, deploy runbook
scripts/               P0 prohibited-provider scanner, secrets scanner, phase gate runner
tests/                 Independent red-team and scanner tests
coordination/          Program board, dependency graph, acceptance matrix, risks, blockers, evidence
```

## Running it

Requires **Node 24+** (built with v26.5.0). Zero npm dependencies — the entire test suite runs on
the Node standard library, using native TypeScript type stripping and `node:sqlite`.

```bash
node --test "packages/**/*.test.ts" "tests/**/*.test.ts" "automation/**/*.test.ts"
```

The single command that reports real status, running every suite and scanner and refusing to
pass a gate on unexecuted evidence:

```bash
node scripts/run-gates.ts
```

Its output is written to `coordination/evidence/gate-report.txt` and `.json`.

## Non-negotiable policies

**Chinese models only.** Allowed: DeepSeek, Qwen/DashScope, GLM/Z.ai, Kimi/Moonshot, MiniMax,
Baidu ERNIE/Qianfan, and local Chinese open-weight models. Any western provider appearing in
code, config, or logs is a P0 failure enforced by `scripts/scan-prohibited-providers.ts`.

**Applications call aliases, never raw model ids.** `mk-fast`, `mk-routine`, `mk-research`,
`mk-code`, `mk-code-fallback`, `mk-reasoning`, `mk-vision`, `mk-voice`, `mk-local`.

**Deterministic code owns task state.** Models may recommend a transition; only the transition
service may perform one, and only along the frozen legal-transition table.

**No agent approves its own work.** Approvals bind a task id, the exact action, a canonical
payload hash, an expiry, and a single-use token, and reject self-approval.

**Unverified means unverified.** A model price or id that could not be confirmed from an official
source is stored as `null` with `verification: 'unverified'`, and the cost estimator refuses to
estimate rather than emitting a plausible guess.

## What an operator must supply before anything runs

See `blockers/P0-blockers.md` for the full list with rationale. In short: one Ubuntu VPS, Docker
on that host, at least two Chinese-provider API keys, a Telegram bot token plus your own user id
as the allowlist, a Postgres instance, and a backup destination with an encryption recipient.
`.env.example` lists every variable **name** the code reads. It contains no values, and never should.
