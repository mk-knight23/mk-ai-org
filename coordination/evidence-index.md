# Evidence Index — Phase 1

Owner: Agent 04 Evidence and QA Director. Every claim made anywhere in this repository must
appear here with a command that reproduces it. A claim without a row here is not a claim, it is
a guess, and the QA Director rejects it.

All commands run from the repository root: `/Users/mkazi/AI Automation July/mk-ai-org`

## Machine-reproducible evidence

| # | Claim | Reproduce with | Evidence artifact |
|---|---|---|---|
| E-01 | Contract behaviour: legal transitions and prohibited-provider detection | `node --test "packages/contracts/**/*.test.ts"` | runner output |
| E-02 | Authoritative state logic: idempotency, illegal transitions, concurrency, approvals, memory scoping, restart recovery | `node --test "packages/core/**/*.test.ts"` | runner output + `coordination/status/team-c.md` |
| E-03 | Model gateway: alias routing, LiteLLM config generation, cost estimator refuses unverified pricing | `node --test "packages/gateway/**/*.test.ts"` | runner output + `coordination/status/team-d.md` |
| E-04 | Telegram surface: full command set, fail-closed allowlist, webhook secret, dedupe, injection resistance | `node --test "packages/telegram/**/*.test.ts"` | runner output + `coordination/status/team-e.md` |
| E-05 | Reliability: breaker, bounded retry, dead letters, health aggregation, budget hard stop, durable emergency stop, auto-rollback | `node --test "packages/reliability/**/*.test.ts"` | runner output + `coordination/status/team-i.md` |
| E-06 | n8n workflow structure, approval-gate ordering, idempotency, alias-only model calls, no literal secrets | `node --test "automation/n8n/**/*.test.ts"` | runner output + `coordination/status/team-f.md` |
| E-07 | Independent red-team suite | `node --test "tests/redteam/**/*.test.ts"` | runner output + `coordination/status/team-j.md` |
| E-08 | No prohibited (western) provider anywhere in the repo — P0 policy | `node scripts/scan-prohibited-providers.ts` | exit code 0 |
| E-09 | No secret committed | `node scripts/scan-secrets.ts` | exit code 0, `secrets-scan: CLEAN` |
| E-10 | The scanners can actually fail (planted violations are caught) | `node --test "tests/scripts/**/*.test.ts"` | runner output |
| E-11 | Consolidated gate status | `node scripts/run-gates.ts` | `coordination/evidence/gate-report.txt` and `.json` |
| E-12 | Shell scripts are syntactically valid | `for f in infra/*.sh; do bash -n "$f"; done` | `coordination/status/team-b.md` |
| E-13 | Backup tar/checksum/manifest/prune path works against temp data | see `coordination/status/team-b.md` for the exact local dry-run command | that file's verbatim output |

## Environment evidence (Wave 1, executed on this machine)

| # | Claim | Reproduce with |
|---|---|---|
| E-14 | Host specs: macOS 26.6, Apple M4, 10 cores, 16 GB RAM, ~99 GB free | `sw_vers; sysctl -n machdep.cpu.brand_string hw.ncpu hw.memsize; df -h /` |
| E-15 | Docker, ollama, uv, psql, brew, tailscale absent; Node 26.5.0, pnpm 11.12.0, git 2.50.1 present | `for c in docker node pnpm git python3 psql ollama tailscale; do $c --version 2>&1 \| head -1; done` |
| E-16 | No project ports occupied before this build | `lsof -nP -iTCP -sTCP:LISTEN` |
| E-17 | Zero relevant credentials present in the environment | `env \| cut -d= -f1 \| grep -iE 'key\|token\|secret\|api'` — prints names only, never values |
| E-18 | Provider endpoints reachable unauthenticated (DNS+TLS+HTTP only, **not** access) | `for u in https://api.deepseek.com https://dashscope-intl.aliyuncs.com https://api.z.ai https://api.moonshot.ai https://api.minimax.io; do curl -s -m 8 -o /dev/null -w "%{http_code}\n" "$u"; done` → 401, 404, 301, 200, 404 |

## Evidence that does NOT exist, and why

These are the operator-evidence keys `scripts/run-gates.ts` looks for under
`coordination/evidence/`. Each is absent, so the corresponding gate is reported BLOCKED. None may
be created by hand — each requires a real executed run against real infrastructure.

| Key | What would create it | Blocked by |
|---|---|---|
| `server-provisioned` | Hardening + preflight passing on a real VPS | B-01 |
| `containers-running` | `docker compose up` succeeding on that host | B-01, B-02 |
| `service-health-live` | Every service reporting healthy on the host | B-01 |
| `e2e-telegram-task` | A real Telegram message producing a real task id and result | B-04 |
| `e2e-provider-call` | An authenticated Chinese-provider call through the gateway | B-03 |
| `e2e-approval` | A real approval issued, approved once, and consumed | B-04 |
| `restart-recovery-live` | A real worker crash recovering with no duplicated external action | B-01 |
| `restore-tested-live` | A real encrypted backup restored into an isolated target, passing health | B-07 |
| `rollback-tested-live` | A real deployment rolled back and returned to health | B-01 |
| `cost-inside-budget` | A measured monthly bill inside the $10–20 envelope | B-01, B-03 |
| `zero-p0-open` | All P0 blockers closed | all of the above |

## Verifying a detector before believing it

Three of this build's defects were detectors that failed silently, so any new check added here must
come with a positive control. Known traps on this host:

| Check | Trap | Use instead |
|---|---|---|
| NUL byte in a file | `grep -qP '\x00'` returns non-zero **even when a NUL is present** (ugrep 7.5.0), so with `2>/dev/null` it reports every file clean | `LC_ALL=C tr -d '\000' < "$f" \| cmp -s - "$f"` |
| "is this file scanned?" | A silent skip is indistinguishable from a clean pass | `scripts/scan-secrets.ts` now reports each skip and **fails** on a skipped source file |
| "does this validator work?" | A check with no failing fixture is dead code that always passes | every scanner and the n8n validator have planted-violation tests; the n8n suite has a meta-test that fails if any check loses its fixture |
| "the type checker will catch a missed `await`" | **It will not catch all of them.** `assert.throws(() => { asyncCall(); })` is a legal void-returning callback, and TypeScript has no no-floating-promises rule. Verified against this repo's own strict config: a probe with both `assert.throws` and `assert.doesNotThrow` around an async call produced **zero** errors. The rejection lands after the assertion returns, so it passes unconditionally | `scripts/scan-vacuous-asserts.ts`, plus `await assert.rejects(...)` / `await assert.doesNotReject(...)` — and for the latter, assert afterwards that the write actually landed, because absence of a rejection is not evidence of success |

## Rules for adding evidence later

1. An evidence file is `{"verified": true, "method": "<exact command or procedure>", "verified_at": "<ISO timestamp>", "notes": "..."}`.
2. `verified: true` means a human or a process observed the real result. Writing it without that
   observation is fabrication, and it is the one failure mode this whole structure exists to prevent.
3. Reachability is never access. A 401 proves a host answers, nothing more.
4. Container startup is never a service health check.
