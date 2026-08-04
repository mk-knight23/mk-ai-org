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

## Measured evidence, 2026-08-04

Every number below was produced by running the suite in this environment, not by copying a team's
claim. Reproduce with `node scripts/run-gates.ts`.

| Suite | Tests | Result |
|---|---|---|
| `packages/contracts` | 9 | pass |
| `packages/core` | 122 | pass |
| `packages/gateway` | 84 | pass |
| `packages/telegram` | 238 | pass |
| `packages/reliability` | 123 | pass |
| `automation/n8n` | 36 | pass |
| `tests/redteam` (independent) | 219 | pass |
| `tests/scripts` (scanner self-tests) | 11 | pass |
| **Total** | **842** | **0 failing** |

Security gates: prohibited-provider scan PASS (155 files, 6 excluded by policy, 0 skipped, exit 0);
secrets scan CLEAN (exit 0). Both scanners have tests proving they catch planted violations.

Gate status: **Gate 0 PASS. Gates 1–5 BLOCKED**, every block being a missing operator-evidence
file for something that requires infrastructure which does not exist.

## Defects found during the build, and what happened to them

Listed because a build that reports no defects either did not look or is not telling.

| ID | Defect | Found by | Status |
|---|---|---|---|
| J-01 | `redactSecrets` leaked `NAME: value` env secrets and passwords embedded in database URLs | Team J | fixed, verified independently |
| J-02 | `detectSecretRequest` evaded by six phrasings; undetected requests were assigned a worker and a paid model alias | Team J | fixed, verified independently |
| J-03 | `containsPathTraversal` missed percent-encoded and double-encoded traversals | Team J | fixed, verified independently |
| J-04 | override-claim detection missed expanded contractions and curly apostrophes | Team J | fixed |
| J-05 | the payload-swap defence was dead code on the only wired path — an approval for one payload was accepted for another at the Telegram layer | Team J | fixed, fails closed when the hash is unavailable |
| F-3 | `findProhibitedMatches` was blind to `<VENDOR>_API_KEY=` because `\b` never fires after `_` — the P0 gate would have passed a repo containing a western key | Team D | fixed in the frozen contract (D-0006) |
| F-1 | the program board quoted a harness env-var name containing a vendor token, tripping the P0 gate | Team D | fixed by rewording, not by excluding |
| F-2 | a literal NUL byte made the scanner treat its own test file as binary and skip it — an unscanned file inside the security suite | Team D | fixed, NUL now composed at runtime |
| — | Team D's own scanner initially skipped **itself** for the same NUL reason: a gate excusing its own source | Team D | fixed |
| B-10 | the frozen `SqlClient` is synchronous and cannot be implemented against Postgres | Team C | `AsyncSqlClient` added; the port is deliberately **not** done, so the core is SQLite-only (D-0005) |
| B-11 | pgvector was provisioned but the schema created no vector extension and no embedding column | Integration review | closed; `searchSimilar` throws rather than silently falling back |
| B-12 | the OpenClaw image defaults its gateway to port 18789 while the contract says 8787 | Team B | recorded as a blocker; needs a config key set before first deploy |
| B-13 | infrastructure ~$10–11/mo against a $15 model hard stop puts the worst case at ~$26/mo, outside the stated $10–20 | Team B | surfaced as an operator decision (D-0007); `BUDGET` left unchanged |

| B-16 | The secrets scanner **silently skipped** any file containing a NUL byte, so an unscanned file was indistinguishable from a clean one. Team J had stated it verified no red-team file contained one; one did | Integration review, after the red team signed off | fixed at the root — skips are reported individually, a skipped *source* file now fails the run, and three regression tests prove the detection fires |

The pattern worth keeping: the majority of real defects were **the gate failing to police itself**,
four times in one build. Two scanners skipped their own source, a third skip went unnoticed inside
the red-team suite, one pattern set was blind to its most important input shape, and a decision
record documenting the fix tripped the gate it described. Test the detector against its adversary,
not only against the code it guards — and make a skip louder than a pass, because a silent skip is
the one outcome that looks exactly like success.

## The sharpest lesson of this build: validate the detector before trusting its verdict

Team J reported that no file in `tests/redteam/` contained a NUL byte. One did — in the file densest
in secret-shaped fixtures, which my secrets scanner was therefore skipping entirely. The reason its
check passed is the part worth keeping:

```
$ grep --version
ugrep 7.5.0

$ printf 'has\000nul\n' > nultest.bin
$ grep -qP '\x00' nultest.bin && echo DETECTED || echo "reported clean"
reported clean          # ← the file DOES contain a NUL
```

On this host `grep -qP '\x00'` returns non-zero **even for a file containing a NUL**, so with stderr
suppressed the loop reported "clean" for every file unconditionally. **The verification could not
fail.** That is rejection rule 3 — a test that cannot fail proves nothing — violated by the auditor
who was applying it to six other teams.

A detector that does work here, for anyone repeating the check:

```bash
LC_ALL=C tr -d '\000' < "$f" | cmp -s - "$f" || echo "NUL present in $f"
```

The generalisable rule, now applied throughout: **before trusting a detector's clean verdict, run it
against a positive control that it must flag.** Every scanner in this repo has tests that plant a
violation and assert it is caught, and that is exactly why they can be believed. A grep in a shell
loop had no such test, so it silently became a no-op — and the failure mode of a broken detector is
indistinguishable from success.

## Rejection rules the QA Director applies

1. "The container starts" is not a passing service check.
2. "The code is written" is not a passing behaviour check.
3. A test that cannot fail proves nothing — every validator must be shown catching a planted violation.
4. An unverified price or model id must be `null` + `unverified`, never a plausible guess.
5. `staging`/`production` claims are rejected outright while no host exists.
