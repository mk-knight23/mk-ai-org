# Dependency Graph and Execution Waves

Owner: Agent 00 Program Director. Concurrency is dependency-aware, not uncontrolled.

## Wave structure actually executed

```
Wave 0  Program setup + frozen contracts               [Program Director + Chief Architect]
        packages/contracts/{task,models,approval,events,budget,sql}.ts
        .env.example, acceptance-matrix.md, gate runner, secrets scanner
                    │
                    ▼
Wave 1  Environment audit (real, executed)             [Team A, inline]
        OS/CPU/RAM/disk, toolchain, ports, existing assets, credential presence
                    │
                    ▼
Wave 2  Six teams in parallel, disjoint directories
        ├── Team C  packages/core/        state machine, approvals, memory, migrations
        ├── Team D  packages/gateway/     provider registry, aliases, LiteLLM config, P0 scanner
        ├── Team E  packages/telegram/    auth, commands, router, approval cards, webhook
        ├── Team B  infra/                compose, hardening, tailscale, backup/restore, runbook
        ├── Team F  automation/n8n/       8 workflows + structural validator
        └── Team I  packages/reliability/ breaker, retry, DLQ, health, budget, stop, rollback
                    │
                    ▼
Wave 3  Independent QA and red team                    [Team J, tests/redteam/]
                    │
                    ▼
Wave 4  Integration + gate evaluation                  [Integration + QA Directors]
```

## Why each Wave-2 team could start immediately

Every Wave-2 team depends **only** on the frozen Wave-0 contracts, never on another Wave-2
team's output. That is what made six-way concurrency safe:

| Team | Depends on | Does NOT depend on |
|---|---|---|
| C | `task.ts`, `approval.ts`, `events.ts`, `sql.ts`, `budget.ts` | any other team |
| D | `models.ts`, `budget.ts`, `sql.ts` | C's database |
| E | `task.ts`, `approval.ts`, `models.ts`, `budget.ts` | C's implementation (injected interfaces) |
| B | `sql.ts` (ports), `.env.example` (names) | all packages |
| F | `events.ts`, `task.ts`, `models.ts`, `budget.ts` | running services |
| I | `events.ts`, `budget.ts`, `task.ts`, `sql.ts` | C's implementation (own SQLite fixtures) |

Team J is deliberately **last** and independent: it must test what was actually built, not what
was planned, and it must not be authored by the teams it audits.

## Team H not dispatched — recorded scope decision

Team H (coding organization) requires an installed coding agent plus a scoped
`GITHUB_SANDBOX_PAT`. Neither exists (blocker B-06). Dispatching it would have produced a report
with no executable substance, which the directive explicitly forbids. Recorded rather than faked.

## Never-concurrent operations (enforced by directory ownership)

No two agents shared a writable path. Additionally these were serialized by construction:
schema definition before any dependent code; contract freeze before implementation; all
implementation before red-team; red-team before gate evaluation. Migrations, deployments,
firewall and DNS writes, secret rotation and restores were never run at all — see
`blockers/P0-blockers.md`.

## File-ownership map (the anti-collision rule)

| Path | Sole owner |
|---|---|
| `packages/contracts/**` | Chief Architect (frozen — change needs a decision record) |
| `packages/core/**` | Team C |
| `packages/gateway/**`, `scripts/scan-prohibited-providers.ts` | Team D |
| `packages/telegram/**` | Team E |
| `packages/reliability/**` | Team I |
| `automation/n8n/**` | Team F |
| `infra/**` | Team B |
| `tests/redteam/**` | Team J |
| root files, `scripts/run-gates.ts`, `scripts/scan-secrets.ts`, `coordination/*.md` | Program Director |
| `coordination/status/<team>.md` | that team only |
