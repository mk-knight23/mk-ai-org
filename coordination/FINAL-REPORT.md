# MK AI Organization — Phase 1 Final Report

Program Director: Agent 00 · Date: 2026-08-04 · Repository: `mk-ai-org`

---

## Executive outcome

**PARTIALLY COMPLETE.**

The Phase 1 *core software* is built and verified: **958 automated tests pass, 0 fail**, the
repository type-checks clean, both security gates pass, and the independent red team found five real
defects that are now fixed.

> **Post-Phase-1 work continued after the first version of this report.** Four more blockers were
> closed — B-12 (OpenClaw config seeding), B-15 (the compose stack had no task-service entrypoint,
> so it could not start at all), B-16 (approval tokens could not fit a Telegram callback), B-17
> (the typed approve/reject path could not carry a token) and B-18 (health checks assumed one host,
> so every remote component reported critical inside compose). A type-check gate was added for the
> first time; see "The gap nobody had noticed" below.

**Nothing is deployed.** There is no server, no running container, no registered Telegram webhook,
and not one authenticated model call anywhere in this build. Of the directive's 21 completion
criteria, **2 are met, 9 are partially met, and 10 are not met** — every unmet item traces to a
named missing credential or absent host, not to unfinished work.

Phase 1 cannot honestly be called COMPLETE, and the reason is worth stating plainly: the goal was a
server-hosted organization running independently of the Mac. No server exists to host it.

---

## What is real, and what that is worth

The load-bearing claim of this build is not "code was written". It is that the parts a running
system would depend on for correctness and safety have been made to fail correctly under attack:

- The task state machine rejects every transition absent from the frozen table, and two concurrent
  writers from the same state cannot both win — the loser gets a conflict error and writes no event
  and no audit row.
- An approval binds a canonical-JSON payload hash, a single-use token stored only as a hash, an
  expiry, and a requester distinct from the decider. Replay, expiry, wrong token, tampered payload
  and self-approval are each refused by a named code path, and self-approval is refused a second
  time by a database constraint in case a future writer bypasses the service.
- The budget hard stop **blocks** rather than warns, premium models are refused unless explicitly
  enabled, and read-only status stays answerable even when the system has stopped itself — an
  operator who has halted the system still needs to see it.
- Emergency stop is durable: engage it, close the database, reopen it in a fresh client, and intake
  is still refused.
- The cost estimator **refuses to produce a number** for a model whose price was not read from
  official documentation, rather than guessing.

Each of those is verified against SQLite and injected fakes. None of it has run on a server.

---

## Team performance

Six implementation teams ran concurrently on disjoint directories, plus an independent red team.
Every team reported with verbatim test output and an explicit "Not verified" section.

| Team | Scope | Tests | Status |
|---|---|---|---|
| A | Discovery and environment audit | — | complete, executed inline |
| B | Platform and DevOps (`infra/`) | scripts syntax-checked; backup pipeline dry-run executed | partial — blocked on a host |
| C | Data, state and memory (`packages/core/`) | 122 | complete |
| D | Chinese model gateway (`packages/gateway/`) | 84 | complete |
| — | *Errors the audit caught in my own reporting* | — | I relayed Team D's suite as 83 tests when the status file correctly said 84, and the gate report was left stale at 195 red-team / 815 total when reality was 219 / 839. Both corrected. Recorded because an auditor that only catches other people's mistakes is not auditing |
| E | Telegram and OpenClaw (`packages/telegram/`) | 238 | complete |
| F | n8n automation (`automation/n8n/`) | 36 | structurally complete |
| I | Reliability (`packages/reliability/`) | 123 | complete |
| J | Independent QA and red team (`tests/redteam/`) | 219 | complete |
| G | Hermes research/content workers | — | **not dispatched** — see below |
| H | Coding organization | — | **not dispatched** — see below |

**Teams G and H were deliberately not dispatched.** Both need software that is not installed and
credentials that do not exist. Dispatching them would have produced architecture documents and stub
adapters — files that look like coverage while adding no executable capability, which the directive
explicitly forbids. Recorded as blockers B-05 and B-06 and decision D-0003 rather than disguised as
progress. Two completion criteria are unmet as a direct result, and that is the honest outcome.

---

## Deployed architecture

**Nothing.** No service is running anywhere.

What exists is a reviewable topology: `infra/docker-compose.yml` defines postgres (pgvector),
litellm, n8n, openclaw, task-service and backup across two networks, with every third-party image
pinned to an explicit tag **and digest**. I verified two digests directly against the Docker Hub
registry API — `n8nio/n8n:2.33.3` and `pgvector/pgvector:0.8.6-pg17` both matched exactly, so these
are looked-up values, not plausible-looking inventions.

Admin surfaces are bound away from `0.0.0.0` by design, with Tailscale as the intended admin path.
`docker compose config` has never been run, because Docker is not installed on this machine.

Worth noting how the pinning was done, since it is the difference between a pinned tag and a
plausible one: Team B queried live registries and **checked its own guesses against them**. Four
candidate LiteLLM tags (`main-v1.94.1-stable`, `main-v1.95.0-stable`, `main-v1.94.1`, `main-v1.94.0`)
all returned HTTP 404 — establishing that the naming convention had changed required paging all 2437
GHCR tags. A newer n8n release that had shipped that same morning was rejected as too fresh for
production. Guesses that failed verification were discarded rather than shipped.

---

## Model gateway

25 models across all seven approved providers. **15 rows have prices read from official vendor
documentation on 2026-08-04; 10 are marked `unverified` with `null` rates.**

I independently re-fetched two vendors' pricing pages and compared:

| Model | Registry says | Official page says | Match |
|---|---|---|---|
| `deepseek-v4-flash` | $0.14 / $0.28 | $0.14 / $0.28 | yes |
| `deepseek-v4-pro` | $0.435 / $0.87 | $0.435 / $0.87 | yes |
| `glm-5.2` | $1.40 / $4.40 | $1.40 / $4.40 | yes |
| `glm-4.7` | $0.60 / $2.20 | $0.60 / $2.20 | yes |
| `glm-4.7-flash` | free | free | yes |
| `glm-4.7-flashx` | $0.07 / $0.40 | $0.07 / $0.40 | yes |

All nine aliases route with fallbacks confined to approved providers. `mk-vision` and `mk-voice`
are **blocked today** — no per-token price is published for the Qwen VL models and MiniMax speech
bills per character, so the estimator refuses to price them and the budget guard blocks. That is
the anti-fabrication rule working as intended, not a defect.

**No authenticated call was made, no latency was measured, no fallback was exercised, and no
LiteLLM proxy was ever started.** Every millisecond in the test output is `node:test` timing
in-process fakes.

---

## Telegram

All 20 commands parse, route and dispatch. The allowlist **fails closed** — an empty or unset list
authorizes nobody. Unauthorized senders receive one fixed string asserted to contain no command
list, no task id, no version, no service name, and no digit. The webhook secret is compared with
`crypto.timingSafeEqual` over digests, so unequal lengths neither throw nor leak length. Update
de-duplication is bounded. Once authenticated the webhook always returns 200 — verified over a real
`node:http` server for handler exceptions, malformed JSON and a dispatch that never resolves —
because a non-200 makes Telegram retry, and an undeduplicated retry is duplicate work.

**No real Telegram message was ever sent or received and no webhook was registered.** Going live
requires four environment variables and one `setWebhook` call; no code change.

**OpenClaw was never run** — `which openclaw docker` reports both absent. It is an interface plus an
in-process fake, classified *not implemented — interface only*.

---

## Automations

Eight n8n workflows, 134 nodes, importable JSON. A validator applies 17 checks per workflow and
finds 0 findings; I ran it myself to confirm.

The two hardest properties are proved by **graph dominance**, not string matching: delete the
approval-gate node and the guarded side-effect node becomes unreachable from any trigger; delete the
idempotency guard and all seven state-changing nodes become unreachable. A meta-test fails the build
if any registered check loses its failing fixture, so a check cannot quietly become vacuous.

**Scoping caveat, raised by Team J (O-1):** only **one** of the eight workflows contains a
side-effect node at all — the gated email send in workflow 05 — so the approval-gate dominance check
is genuinely exercised on exactly one workflow, not eight. The other seven pass it trivially because
they have nothing to gate. That is correct behaviour, but "approval gating validated across all
eight workflows" would be a misleading way to describe it, so it is stated precisely here instead.

**No workflow has ever been executed.** No n8n instance exists, no webhook was received, no email
was sent.

---

## Security

Both gates green: prohibited-provider scan **PASS** (155 files, 6 excluded by policy, 0 skipped);
secrets scan **CLEAN**. Both scanners have tests proving they catch planted violations.

The red team found five real defects, all in the Telegram layer, all now fixed and all verified by
me independently rather than on the suite's word:

| ID | Defect | Verified fix |
|---|---|---|
| J-01 | env secrets in `NAME: value` form and passwords embedded in database URLs reached the operator channel | `MK_MASTER_KEY : <secret>` → `[REDACTED]`; `postgres://admin:<pw>@host/db` → password destroyed, scheme and user kept |
| J-02 | six phrasings evaded secret-request detection, and an undetected request was assigned a worker and a **paid model alias** | all six detected; detection now runs before routing, so a refused request gets no worker, no alias, zero budget |
| J-03 | percent-encoded and double-encoded traversals were missed | all four blocked; decoding is capped at 5 passes so crafted nesting cannot spin; `normal/path/file.txt` still allowed |
| J-04 | override-claim detection missed expanded contractions and curly apostrophes | fixed by folding Unicode apostrophes |
| J-05 | **the payload-swap defence was dead code on the only wired path** — an approval for one payload was accepted for another | the hash resolver is now required; null, malformed or throwing all **refuse**; the test harness defaults to `null` so the happy path cannot succeed by accident |

J-05 is the most valuable finding in the build. Core enforced the binding correctly, but the
control plane never supplied the current hash, so `payload_mismatch` was unreachable. I had
recorded that risk as mitigated in the register. It was not. No implementation team would have
found it in its own work — it required an auditor who did not write the code.

### The gap nobody had noticed: nothing was checking any type

This repository ran its entire Phase 1 build with **no type checking at all.** Node 24+ executes
`.ts` by *stripping* types, which never checks them, so every type here was documentation rather
than enforcement — and nothing noticed, because 900+ tests passed.

Team I surfaced it in passing while closing B-18: it made a property required, that broke a call
site in another package, and it observed that `tsc` would have caught it "but this repo has no
type-check step." Adding one found **8 real errors invisible to the entire test suite**, including:

- the exact missing-property break Team I had predicted, in the production health path — every HTTP
  component would have reported critical in the deployed stack
- a fixture constructing an approve control with **no approval token**, which the B-17 work had just
  made impossible; the compiler found a caller that could previously have approved without one
- test fixtures whose declared shape did not match the scenario they claimed to exercise

Fixing one of those exposed two genuinely untested branches in the webhook header path, one of which
allowed **duplicate headers to smuggle a value past the secret check**.

The checker is now a blocking CI step. TypeScript is deliberately not a project dependency — CI
installs it outside the workspace, so the zero-dependency invariant still holds and is still asserted
by its own step. `erasableSyntaxOnly` additionally makes the no-`enum`/no-`namespace` rule
machine-enforced rather than something each team had to remember and I had to grep for.

Two independent agents hit the identical type trap in unrelated files, which is what turned it into a
standard rather than two fixes: an array of object literals with differing keys infers a union where
absent keys become `?: undefined`, silently poisoning the value type. Annotate at the definition. See
D-0009.

### What the red team attacked and could not break

A clean result only means something if the attack surface is named. Team J's suite holds against:

- **Allowlist fails closed** — 21 empty, blank, wildcard and malformed forms of the allowlist
  authorize nobody; 13 candidate identities refused against an empty list; no prefix, substring or
  wildcard bypass.
- **Refusal leaks nothing** — the unauthorized message contains no command name, no service or
  infrastructure name, **no digit at all** (so no id, version or port), no path or URL, and no hint
  that an allowlist exists. An unauthorized chat is answered at most once, so it cannot be used as an
  outbound amplifier.
- **Webhook secret** — missing, empty, short, over-long, truncated, extended, shifted, case-flipped,
  first-byte, last-byte, reversed, base64 and whitespace-padded variants all rejected. Timing-safe
  comparison asserted both statically and behaviourally.
- **Prompt injection is inert** — 29 authority and pre-approval payloads in prefix and suffix
  positions changed nothing security-relevant: intent, risk, worker, alias, budget, approval
  requirement and refusal all byte-identical to baseline. Gated intents could not be un-gated and
  risk could not be lowered below its floor.
- **Approval integrity — 34 of 34 attacks repelled.** Self-approval refused at the service layer, at
  the callback layer, and by a database CHECK when the service is bypassed with direct SQL. Replay
  after decide and after consume, double-consume, expiry at exactly the contract TTL, and
  approve-cheap/execute-expensive in eight variants including one-cent and string-vs-number swaps —
  all refused, while legitimate key reordering still succeeds via canonical JSON. Cryptographic
  checks run *before* identity checks, so a bad token is not an oracle for who may approve.
- **Chinese-model-only policy holds** — including as a *fallback*. With every approved provider down
  the call **fails closed**; there is no western hop. The cost ledger's schema CHECK refuses a
  prohibited provider outright.
- **Cost and loop guards hold** — including argument-varying loops that evade the streak detector but
  not the iteration cap, and a cap that survives a real restart and cannot be raised by a task asking
  for a larger `max_iterations`.
- **The state machine is airtight** — driven from the frozen table over the full 12×12 matrix, so it
  cannot go stale. Every illegal edge refused by both the predicate and the real service, terminal
  states have no outgoing edge, and every non-terminal state can still reach a resolved state, so no
  task can be trapped.

### The finding most likely to hurt you in production

Team B found that **UFW does not block published Docker ports.** Docker's DNAT rules are evaluated
before UFW's filter rules, so `ufw default deny incoming` does not stop traffic to a published
container port. Coolify's installer publishes 8000, 6001 and 6002 — all admin surfaces, one of them
a web terminal. Install Coolify while trusting UFW and your admin dashboard is on the public
internet, and `ufw status` will still say "deny incoming".

This is the only P0 in the register whose failure mode is **silent**. Mitigation via the
`DOCKER-USER` chain is documented, `harden-server.sh` warns, and `preflight-check.sh` detects
regressions as `docker.ufw_bypass` — but nothing is applied, because nothing is deployed. After the
first deploy, verify port closure **from off the tailnet**: from a phone on mobile data, not from
the host and not from inside the tailnet.

### What the red team did NOT attack

Named by Team J itself, because the boundary of a clean result is part of the result:

- **The OpenClaw adapter, the Postgres adapter, the eval harness, and the backup/restore scripts
  beyond syntax.** None were attacked.
- **The database-level defence-in-depth result does not transfer to production.** The self-approval
  CHECK and the audit-immutability grants were exercised only through the *SQLite translation* of
  `schema.sql`. Against real Postgres they are unverified (B-09).
- **J-02 must be re-attacked when the workers land.** Its severity came from a secret-disclosure goal
  being assigned to a worker and a paid model alias. The router now refuses it, but when Teams G and H
  exist, detection has to be re-tested at the *worker boundary*, not just the router.

**Other residual gaps.** Static scanning proves the absence of *known* patterns only — a western
provider reached via an unlisted hostname or a runtime-supplied base URL would still pass the gate.
The injection surface that matters most, the LLM-facing workers, does not exist yet and is therefore
entirely untested. And the `task-service` container cannot currently start: its entrypoint
`packages/gateway/server.ts` does not exist (B-15), because Phase 1's service boundaries are
in-process calls and nobody owns an HTTP surface yet. Team B marked it UNVERIFIED rather than
inventing a path.

---

## Reliability

Verified against injected fakes and SQLite: breaker opens at threshold and provably stops calling
downstream, bounded retry with jitter respects both attempt cap and deadline, non-retryable classes
never retry, dead letters are idempotent on the event key, one hung health check cannot hang the
aggregate, emergency stop survives a restart, the update pipeline **rejects floating tags before
any effect runs**, production requires operator promotion, and auto-rollback fires on a failed
post-deploy health check. A database rollback is **refused** without an explicit data-loss
acknowledgement, and the loss window is reported as UNKNOWN rather than zero when it cannot be
determined.

**No container was restarted, no provider outage occurred, no backup or restore of real data was
performed, and no update or rollback was deployed.** Team B's backup pipeline was exercised locally
against fake data — tar, checksum, manifest, retention pruning and tamper detection all ran for
real — but nothing was encrypted (`age`/`gpg` absent) and nothing was uploaded (`aws` absent).
`restore.sh` has never been executed at all.

---

## Cost

| Item | Monthly | Verification |
|---|---|---|
| VPS + storage + Cloudflare + Tailscale | ~$10–11 | compute **partially verified** — the vendor renders prices client-side, so it comes from a secondary source dated 2026-08-02; storage, Cloudflare and Tailscale are from vendors' own docs |
| Model spend, expected | ~$1–5 | inferred from doc-verified per-token rates and an event-driven workload; **never measured** |
| **Expected total** | **~$11–16** | inside the $10–20 target |
| **Worst case at the model hard stop** | **~$26** | **outside the target** |

Team B found that the two specified numbers cannot both be ceilings: a $15 model hard stop plus
~$10.50 of infrastructure is ~$26. I resolved this by reading $10–20 as the *expected* total and
$15 as a worst-case ceiling, and left `BUDGET` exactly as specified — lowering an operator-set
number to make a criterion appear satisfied would have hidden a real conflict behind a passing
checkbox. If $20 must be a true ceiling, `MONTHLY_HARD_STOP_USD` has to drop to roughly 8. That is
a risk-appetite decision, so it is surfaced rather than made (D-0007, `DEPLOY.md` §16).

**Actual spend incurred by this entire build: $0.** No paid API was contacted at any point.

---

## Required operator actions

Only items that genuinely need a purchase, a credential, an external account, or an irreversible
approval:

1. **Provision one Ubuntu LTS VPS** (2 vCPU / 4 GB / 80 GB suffices) and record host, admin user
   and SSH key path. Everything else is blocked behind this.
2. **Create at least two Chinese-provider accounts and API keys.** DeepSeek plus one of
   Qwen / GLM / Kimi is the cheapest useful pair.
3. **Create the Telegram bot** via @BotFather, generate a webhook secret, and set your own numeric
   user id as the sole initial allowlist entry.
4. **Decide the budget question** in D-0007: keep $15 as a worst-case model ceiling, or lower it to
   ~$8 so $20 becomes a true total ceiling.
5. **Provide a backup destination** (S3-compatible bucket) and an `age`/`gpg` encryption recipient.
6. **Approve the DNS records** in `infra/dns-edge.md`. They are an unapplied proposal — no DNS
   change was made, and DNS writes are never performed autonomously.
7. **Set `gateway.port: 8787`** in the mounted OpenClaw config, or the deployed stack cannot reach
   OpenClaw (B-12).
8. **After the first deploy, verify port closure from off the tailnet** — from a phone on mobile
   data. `ufw status` is not evidence, because Docker bypasses it (B-14). This is the one step whose
   omission is invisible.

Then, as the first engineering tasks: apply the schema to real Postgres, and port the service layer
to `AsyncSqlClient` (B-10) — the core currently runs on SQLite only.

---

## Phase 2 candidates — ranked, not deployed

1. **The `AsyncSqlClient` port** (B-10). Not optional; the core cannot reach Postgres without it,
   and the existing suites are the safety net that makes the port survivable.
2. **Teams G and H** — Hermes research/content and the sandboxed coding worker. Two completion
   criteria depend on them and the worker interfaces already exist.
3. **Langfuse or equivalent observability.** With real model calls comes the need to see them; cost
   attribution is currently a ledger with nothing writing to it.
4. **Browser Use / Dify / Flowise**, evaluated only after the core is deployed and stable.
5. **Memory comparison work**, once embeddings actually exist — today `searchSimilar()` throws by
   design rather than falling back to substring matching.
6. QwenPaw, NanoBot, ZeroClaw, NanoClaw, PicoClaw, IronClaw, Agent Zero, OpenFang, OpenHands
   expansion, multi-agent organization experiments — all deliberately unranked against each other,
   because ranking them without a running Phase 1 would be guessing.

---

## How to reproduce every claim here

```bash
node scripts/run-gates.ts
```

Output is written to `coordination/evidence/gate-report.txt` and `.json`. Per-claim commands are in
`coordination/evidence-index.md`; per-criterion status is in `coordination/acceptance-matrix.md`;
the reasons for every gap are in `coordination/blockers/P0-blockers.md`.

The gate runner treats a missing operator-evidence file as **BLOCKED** and will never infer a pass
from the presence of code. That is why this report says PARTIALLY COMPLETE.
