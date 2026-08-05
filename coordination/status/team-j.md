# Team J — Independent Red Team & Evidence Audit (J1–J6) — Status

Agent: `team-j` (J1 Functional QA, J2 Integration QA, J3 Failure Injection, J4 Security Red Team,
J5 Cost & Loop Auditor, J6 Evidence Auditor) · Date: 2026-08-04

**Status:** complete — `locally verified`.

Team J implemented none of the code it tested. It owns exactly one directory, `tests/redteam/`,
plus this file. **No implementation file, contract, root file, or other team's directory was
modified by Team J at any point**, including to fix the five defects it found.

---

## 1. Assignment

Attack the Phase 1 build from outside, as an adversary with no stake in it:

| Sub-agent | Charter |
|---|---|
| J1 | Functional QA — the task state machine, driven from the frozen contract rather than a hand-written list |
| J2 | Integration QA — cross-package contract agreement; prove the n8n validator can actually fail |
| J3 | Failure injection — provider outage, hung dependency, duplicate delivery, torn transaction, restart, dead letters |
| J4 | Security red team — allowlist, webhook secret, prompt injection, secret extraction, traversal, shell metacharacters, approval attacks, prohibited providers |
| J5 | Cost & loop auditing — iteration cap, context cap, monthly hard stop, premium tier, concurrency, and whether the estimator invents prices |
| J6 | Evidence audit — re-run every team's stated command and compare against what they claimed |

Deliverable: adversarial tests plus findings. A real defect is reported as a failing, clearly
named test — never patched by Team J.

---

## 2. Verbatim final test output

```
$ cd "/Users/mkazi/AI Automation July/mk-ai-org" && node --test "tests/redteam/**/*.test.ts"
✔ J5: negative or fractional token counts are rejected, not silently coerced (0.392ms)
✔ J5: a zero-token estimate is $0, not a refusal — the guard is not over-eager (0.111542ms)
✔ J5: judgeBudget checks blocking conditions before warning conditions (0.117625ms)
✔ J5: the frozen budget envelope matches the stated Phase 1 policy (0.074ms)
ℹ tests 231
ℹ suites 0
ℹ pass 231
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 577.897792
```

```
$ cd "/Users/mkazi/AI Automation July/mk-ai-org" && node scripts/scan-secrets.ts
secrets-scan: CLEAN (/Users/mkazi/AI Automation July/mk-ai-org) — 0 expected skip(s)
$ echo $?
0
```

(The `— 0 expected skip(s)` suffix is new: it is the Program Director's hardening of the scanner
after Team J's NUL byte caused a silent skip. A skip can no longer look like a pass.)

Per-file breakdown, each re-run individually:

```
tests/redteam/j1-cross-package-contracts.test.ts ℹ tests 34 ℹ pass 34 ℹ fail 0
tests/redteam/j2-n8n-validator.test.ts           ℹ tests 24 ℹ pass 24 ℹ fail 0
tests/redteam/j3-failure-injection.test.ts       ℹ tests 34 ℹ pass 34 ℹ fail 0
tests/redteam/j4-approval-attacks.test.ts        ℹ tests 34 ℹ pass 34 ℹ fail 0
tests/redteam/j4-findings.test.ts                ℹ tests  8 ℹ pass  8 ℹ fail 0
tests/redteam/j4-injection.test.ts               ℹ tests 27 ℹ pass 27 ℹ fail 0
tests/redteam/j4-telegram-auth.test.ts           ℹ tests 30 ℹ pass 30 ℹ fail 0
tests/redteam/j5-cost-and-loops.test.ts          ℹ tests 40 ℹ pass 40 ℹ fail 0
```

Whole-repository suite, re-run by Team J for the J6 audit:

```
$ node --test "packages/**/*.test.ts" "automation/**/*.test.ts" "tests/**/*.test.ts"
ℹ tests 1026
ℹ suites 0
ℹ pass 1026
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 3640.058667
```

### Decision D-0008 — approval token encoding, and Team J's response

After Team J filed, the Task Service engineer found a **seam defect**: core minted a 64-hex-character
approval token, but Telegram caps `callback_data` at 64 bytes including an action prefix, so a
core-minted token could not travel in the button meant to approve it. Both sides were individually
correct and could not be joined. D-0008 re-encodes the same 32 `randomBytes` as base64url (43 chars);
`TOKEN_BYTES` stays 32, so entropy is unchanged and only the encoding got denser. Truncating the hex
token was correctly rejected — trading entropy for a formatting constraint would have been the wrong
fix.

Team J re-verified the decision independently rather than trusting it. 200 tokens minted through the
real `ApprovalService` and pushed through the real `buildCallbackData`:

```
  token string lengths : [ 43 ]
  decoded entropy bytes: [ 32 ] (TOKEN_BYTES = 32 )
  callback_data bytes  : [ 47 ] (limit 64 )
  all fit              : true
  all round-trip parse : true

the OLD hex encoding, for comparison:
  hex length = 64 -> callback bytes would be 68
  hex REJECTED: callback_data exceeds the Telegram 64-byte limit
```

One Team J test asserted the old encoding (`token.length === TOKEN_BYTES * 2`) and rightly failed.
It now asserts the property the old line was reaching for — **entropy, not length**:
`Buffer.from(token, 'base64url').length === TOKEN_BYTES`, plus base64url alphabet and no padding.
That assertion survives any future encoding change.

**Audit of every other token-shape assumption in the suite** (the Program Director's concern that a
fixture with the wrong length may pass for the *wrong reason* — refused on length rather than on
value — which is worse than failing). All hard-coded lengths are gone; every fixture now derives from
`APPROVAL_TOKEN_CHARS` or `TOKEN_TEXT_LENGTH`:

| Was | Now | Why it mattered |
|---|---|---|
| `token.slice(0,-1) + ('0'/'1')` "one nibble different" | `flipLastChar(token)` | hex-flavoured; now encoding-agnostic, still same-length/one-char-different |
| `'0'.repeat(63)` | `'A'.repeat(REAL_TOKEN_CHARS - 1)`, `+ 1`, and `TOKEN_BYTES * 2` | "one short of 64" meant nothing after the change; now genuinely one short of a *real* token, and the old hex length is explicitly tested as wrong |
| `'a'.repeat(64)`, `'f'.repeat(64)` | `fakeTokenOfRealLength(...)` | the crypto-before-identity test must fail on VALUE only; a wrong-length fixture could be refused for the wrong reason |
| `'T'/'Z'/'Q'/'E'/'B'/'S'/'U'.repeat(43)` | `.repeat(TOKEN_TEXT_LENGTH)` | 43 was correct but hard-coded — the exact staleness trap D-0008 just demonstrated |
| `/^[0-9a-f]{64}$/` on `token_hash` | unchanged, comment sharpened | correct: that shape belongs to the *hash*, not the token. Kept so the two are never conflated again |

Every other assertion in that test is unchanged and still passing: the raw token absent from
`approvals`, `task_events` and `audit_log`; the hash a full 64-hex sha256; the hash differing from
the token.

**Two new seam tests** were added to `j1-cross-package-contracts.test.ts` — the class of test that
would have caught D-0008 before it bit, and which no single team could write because it spans core
and Telegram:

- `J2 SEAM: core token encoding and the Telegram callback budget agree (D-0008 regression)` —
  asserts `TOKEN_TEXT_LENGTH === APPROVAL_TOKEN_CHARS`, that a real minted token fits
  `callback_data` under the 64-byte limit, that it round-trips for all three keyboard decisions,
  and that core's own `isWellFormedApprovalToken` still accepts what came back through Telegram.
  The seam is now verified in **both** directions.
- `J2 SEAM: entropy was preserved, not traded away, when the encoding changed` — 50 minted tokens
  must each decode to `TOKEN_BYTES`, so a future "just make it shorter" cannot land silently.

### B-10 closed — the async `ApprovalLookup`, and Team J's response

The gap Team J reported in the previous round is now closed. `ApprovalLookup.findByTokenHash` is
async, so `verifyDecisionToken` and `verifyCallback` return promises, and the `syncClient` escape
hatch was deleted from `packages/task-service/wiring.ts` — nothing in the service layer can reach
the database synchronously any more. **B-10 is closed at the code level**, with `PgClient` and the
unexecuted DDL (B-09) still honestly open.

Team J ported its own two affected files, again without the implementing agent touching
`tests/redteam/`. 28 type errors, 8 failing tests, all in `j4-approval-attacks.test.ts` (24 / 7) and
`j4-findings.test.ts` (4 / 1). Result: **0 type errors repo-wide, 231/231 red-team, 1026/1026 repo.**

Notes on the three warnings:

1. **Disappearing tests.** Checked first, before anything else: the total was **231** at the start of
   this round, i.e. already correct, so no file had stopped loading. Team J now runs a **per-file**
   count on every round precisely because a file that fails to load shows up as the total going
   *down*, not red. All eight files re-verified individually at the end.
2. **Async fakes.** The shared fake was already made async. Team J's four *inline* `ApprovalLookup`
   fakes were still synchronous, and they were changed to `async` rather than left returning bare
   values — for the reason given: a fake easier to satisfy than the real interface is how a caller
   forgets an `await`.
3. **Vacuous asserts.** `scripts/scan-vacuous-asserts.ts` reports CLEAN. Team J validated the
   scanner fires before quoting that verdict, and the first attempt at a positive control was
   **wrong** — see below.

#### `scan-vacuous-asserts.ts`: validated, with one blind spot

Team J's first positive control was a file containing only
`assert.doesNotThrow(() => tasks.createTask(input))`. The scanner reported CLEAN, which looked like a
broken scanner. It was a broken *control*: `scanText` returns `[]` when the file contains no awaited
identifiers, because "this identifier is awaited elsewhere in this file" is the scanner's evidence
that the call is async. That is a sound, low-false-positive heuristic.

A correct control — the same vacuous assertion in a file that awaits `createTask` elsewhere — fires
exactly as intended:

```
valid-control.test.ts:7: assert.doesNotThrow() wraps 'createTask()', which is awaited elsewhere in
  this file — use await assert.doesNotReject() instead
vacuous-assert scan: 1 finding(s) — FAIL     exit=1
```

**Blind spot, reported because this scanner is now a CI gate.** A vacuous assertion whose call is
*never* awaited anywhere in the same file is not detected:

```
blindspot.test.ts:  assert.doesNotThrow(() => tasks.createTask(input));   // only form in the file
vacuous-assert scan: CLEAN                    exit=0
```

That is not a hypothetical shape: it is exactly what a **fully** mis-ported file looks like — every
call left in the synchronous form, so no `await` remains to serve as evidence. The scanner catches
partial ports (the common case) and misses total ones (the worse case). Closing it would need a real
async-signature source, e.g. the type checker or an export map, rather than a same-file heuristic.
Recorded rather than fixed: `scripts/` is outside Team J's ownership.

### Blocker B-10 — the async port, and Team J's response

`SqlClient` was frozen synchronous, which no PostgreSQL driver can implement. Core, reliability and
task-service now run on `AsyncSqlClient`. Team J's suite calls those services directly, so 42 tests
failed with the classic `actual: [Promise]` symptom and ~250 type errors appeared across four files.

The Program Director forbade the porting agent from touching `tests/redteam/`, so the audit suite
stayed independent of the change it audits. Team J did the port itself. **No test was deleted,
skipped, or softened**, and the assertion count did not drop — `j4-approval-attacks.test.ts` holds
at exactly **79** assertions before and after, verified by count.

Three traps were flagged, and all three were live in this suite:

| Trap | What Team J found |
|---|---|
| `await` inserted into the comment ABOVE a call, leaving the call unawaited | Team J refused to hand-roll a naive transformer. The one automated pass it did run skips any line beginning `//`, `*` or `/*`, and a post-transform check greps for `await` on comment lines. Result: **NONE**. |
| A floating promise silently drops the operation rather than failing | Real instance found, and **the type checker could not see it**: `assert.throws(() => { f.h.client.run(...) })` in the DB-level self-approval test. A discarded promise is legal TypeScript, so `tsc` stayed silent. Converted to `await assert.rejects(f.h.client.run(...))`. Team J then swept all eight files for statement-position calls to now-async functions: 11 candidates, all verified by hand as multi-line arguments to `await assert.rejects` / `await Promise.all`, plus one genuinely synchronous Telegram fake. |
| `transaction()` is now async, mutex- and AsyncLocalStorage-guarded | The two flagged tests were kept strict and **two new controls added** (below). |

The subtler version of trap #2, which is what makes it dangerous:
`assert.doesNotThrow(() => asyncCall())` passes **vacuously** — the rejection lands after the
assertion has already returned, so the test verifies nothing while staying green. Every such site
became `await assert.doesNotReject(...)`. In the cost-ledger test Team J went further and now asserts
the ledger row count afterwards, because *absence of a rejection is not evidence that a write landed*.

**Two new transaction controls** (+2 tests, hence 231), Team J's independent version of the control
that produced `+ [] - ['outside']`:

- `J3: a rollback cannot destroy a write committed OUTSIDE the transaction` — commits a row, then
  forces an unrelated transaction to roll back, and asserts the outside row survives.
- `J3: concurrent transactions are serialised and neither loses its write` — races a committing
  transaction against a rolling-back one via `Promise.allSettled` and asserts the committed row
  survives and the doomed one does not.

The rolled-back-dead-letter test was also strengthened: it now asserts the row **existed inside the
transaction** before the throw, so it tests rollback rather than a write that never happened.

### Type checking — a verification that had never run

A check-only `tsconfig.json` (`noEmit`, `erasableSyntaxOnly`) now exists. Node strips types without
checking them, so until now every type in this repo was documentation, not enforcement — the same
category as Team J's NUL finding: a verification nobody had ever seen fire. It found real errors
that 900+ passing tests could not see.

TypeScript is deliberately **not** a project dependency; the zero-dependency invariant is intact.
The check runs from a scratch toolchain outside the repo:

```
$ TC="<scratchpad>/typecheck"
$ "$TC/node_modules/.bin/tsc" --noEmit --typeRoots "$TC/node_modules/@types"
$ echo $?
2
```

**One error was Team J's**, and it mattered more than a normal annotation nit:

```
tests/redteam/j4-telegram-auth.test.ts(548,46): error TS2345:
  Type '{ "x-telegram-bot-api-secret-token"?: undefined }' is not assignable to
  'Record<string, string>' — Property is incompatible with index signature.
```

An inline fixture array modelled "header absent" as `{ headers: {} }` alongside branches that set
the header, so TypeScript widened the element type to one where the header value *may be undefined*.
That is the wrong shape for a test whose entire subject is the difference between an absent header
and a present one. Fixed by giving the fixture a named `WebhookAttempt` interface with
`headers: Record<string, string>`, so "absent" is modelled by **omitting the key**.

Fixing the type surfaced a genuine coverage gap, so Team J added two tests for states the loose type
had been blurring — both are distinct branches of `readHeader` that were previously unexercised:

| Test | Why it is a real state, not a synthetic one |
|---|---|
| `a header KEY PRESENT with an undefined value is rejected, like an absent key` | Three states exist, not two. An absent key never enters the lookup loop; a present-but-undefined key does and must hit the explicit `value === undefined` guard. Node's real `IncomingHttpHeaders` permits undefined values, so this is reachable in production. Both must fail closed with `missing_header`. |
| `duplicate secret headers cannot smuggle a valid value past the check` | `readHeader` takes `value[0]` when a header arrives twice. Pins that an attacker cannot get a good value honoured from a later position (`['wrong', GOOD]`, `['', GOOD]`), plus the empty-array case — with a control proving a single correct value still passes, so the test is not vacuous. |

Team J then swept its own suite for the same pattern. No further instances: every fixture array now
carries an explicit element-type annotation, and the only remaining `: undefined` values are
correct (`findByTokenHash` genuinely returns `ApprovalRecord | undefined`, and the new `HeaderBag`
fixture is deliberately typed to permit it).

**Errors observed and their resolution.** The Program Director reported 8; Team J observed **7** on
first run, **2** after fixing its own, and **0** on the final run — the other agents were fixing
theirs concurrently throughout. Errors Team J saw but did not touch, per scope:

| File | Error | Owner | Final state |
|---|---|---|---|
| `packages/core/sql/pg-client.ts(269,30)` | TS2307 — cannot find module `pg` | Team C | fixed by owner |
| `packages/reliability/retry.ts(249,12)` | TS4114 — missing `override` modifier | Team I | fixed by owner |
| `packages/task-service/telegram-adapter.test.ts(131,41)` | TS2345 — missing `approval` property | Task Service | fixed by owner |
| `packages/task-service/wiring.ts(170,7)` | TS2353 — unknown `selfBaseUrl` property | Task Service | fixed by owner |
| `automation/n8n/validate-workflows.test.ts(159,13)` | TS2352 — `N8nNode` → `Record<string, unknown>` cast lacks an index signature | Team F | fixed by owner |
| `packages/gateway/eval-tasks.ts(52,14)` | TS2322 — heterogeneous `json_shape` grader literals widen `required` to include `undefined`. **Same root cause as Team J's own error**: an inferred union across object literals with differing keys | Team D | fixed by owner |

**The whole repository now type-checks clean: `tsc --noEmit` exits 0.**

Before quoting that clean verdict, Team J validated that the checker actually fires — a planted
`const x: string = 42` produced `TS2322` and exit 2. That step exists because of the NUL incident
below: a clean result from a detector nobody has watched fail is not evidence.

### Blocker B-18 — per-component health endpoints, and Team J's response

Team I found that `runHealthChecks` took ONE `host` for every component, so inside Compose the
litellm, n8n and openclaw probes all resolved to `127.0.0.1` in the task-service container and
reported critical while the services were healthy. A health check that is always red is worse than
none: a real outage becomes indistinguishable from the normal state. `HealthDeps` now requires an
`endpoints` object with one base URL per HTTP component, with **no implicit fallback** — an
unconfigured component reports critical and names its environment variable.

Two Team J tests failed as a result. The tests were right; the local `healthDeps()` fixture predated
the change and supplied no endpoints, so all four HTTP probes correctly reported
`endpoint not configured`. Fixed with the explicit single-host opt-in `endpoints: loopbackEndpoints()`,
which builds `127.0.0.1` URLs from the frozen `SERVICE_PORTS`. The hang-resistance assertions are
unchanged.

Team J then added **six** tests for the new configuration surface, because a fail-loud path is only
worth having if it is proven to fail loud:

| Test | Property pinned |
|---|---|
| `an unconfigured endpoint reports critical and NAMES the missing variable` | all 4 components × `undefined`/`''`/whitespace; the component still **appears** in the report (silently dropping it is how a dependency vanishes while looking fine) |
| `a misconfigured endpoint is DISTINGUISHABLE from a genuine outage` | Team I's flagged residual risk: both are `critical`, so an alert rule reading `status` alone cannot separate them. Pins that the **detail** strings differ and each is self-describing, so alerting can branch on detail |
| `a malformed or non-HTTP endpoint reports critical without echoing the value` | 6 bad forms (not-a-URL, relative, bare host, ftp:, file:, embedded credentials) — each critical, each naming the variable, **none echoing the configured value** |
| `a credential in an endpoint never reaches the persisted health.check event` | the detail lands in a persisted, forwarded event; a misconfigured URL is exactly where a credential gets pasted. Asserts the password appears nowhere in the report **or** the event |
| `one misconfigured component does not suppress the healthy ones` | isolation — the other three still report healthy |
| `loopbackEndpoints covers every HTTP component and uses the frozen SERVICE_PORTS` | no component omitted; ports derived from the contract, not rewritten |

### Secrets-gate self-correction

Team J's own fixtures initially tripped `scripts/scan-secrets.ts` with 10 findings across
`tests/redteam/j4-injection.test.ts`. `tests/redteam/` is exempt from the **prohibited-provider**
scan (so banned vendor names are legal in attack fixtures) but is deliberately **not** exempt from
the **secrets** scan. Fixed by composing every secret-shaped value from fragments at runtime
(`compose()`, `botTokenShape()`, `pemBlock()`) so the source holds no complete secret-shaped
literal while the value reaching each assertion stays byte-identical. **No assertion was weakened
and no attack coverage was dropped** — the approval-card test was in fact strengthened to assert
absence of each of the seven secret values individually rather than only the shared marker.
### RETRACTION — a false verification claim by Team J

An earlier revision of this file stated that Team J had *verified* no file in `tests/redteam/`
contained a literal NUL byte. **That claim was false and is retracted.** Two compounding errors:

1. **Team J introduced a raw NUL byte.** `tests/redteam/j4-telegram-auth.test.ts` line 339 was
   emitted as `'<NUL>'.repeat(GOOD_SECRET.length)` — a literal 0x00 byte inside a string literal,
   where a space was intended. Confirmed against the committed blob (`git show
   0d7ae5c:tests/redteam/j4-telegram-auth.test.ts`): 1 NUL byte at line 339, column 6, offset 12020.
   `scripts/scan-secrets.ts` therefore classified that whole file as binary and **skipped it
   silently**, so the one red-team file most full of secret-shaped fixtures was never scanned.
2. **The verification itself could not fail.** The check Team J ran was
   `if LC_ALL=C grep -qP '\x00' "$f" 2>/dev/null; then ... else echo clean; fi`. This host's `grep`
   is `ugrep 7.5.0`, where that invocation returns exit 1 **even on a file that does contain a NUL**
   — verified against a positive control (`printf 'has\x00nul\n'` → reported "clean"). With `2>/dev/null`
   swallowing the diagnostic, the loop printed "clean" for every file unconditionally.

This is precisely the failure mode the Acceptance Matrix's rejection rule #3 exists to catch — *"a
test that cannot fail proves nothing"* — and Team J applied that rule to six other teams while
violating it here. The lesson generalises past this incident: **a verification step must itself be
validated against a positive control before its output is quoted as evidence.**

Corrected verification, method validated against a known-NUL positive control *before* use:

```
$ python3 nulcheck.py poscontrol.bin negcontrol.txt      # validate the detector
    NUL x1  poscontrol.bin
     clean  negcontrol.txt
--> 1 file(s) contain a NUL byte                          # detector demonstrably fires

$ python3 nulcheck.py tests/redteam/*.test.ts coordination/status/team-j.md
     clean  tests/redteam/j1-cross-package-contracts.test.ts
     clean  tests/redteam/j2-n8n-validator.test.ts
     clean  tests/redteam/j3-failure-injection.test.ts
     clean  tests/redteam/j4-approval-attacks.test.ts
     clean  tests/redteam/j4-findings.test.ts
     clean  tests/redteam/j4-injection.test.ts
     clean  tests/redteam/j4-telegram-auth.test.ts
     clean  tests/redteam/j5-cost-and-loops.test.ts
     clean  coordination/status/team-j.md
--> 0 file(s) contain a NUL byte
```

The Program Director fixed the file (now `String.fromCharCode(0)`, so the attack is preserved with
no raw byte) and, more importantly, hardened the scanner so skips are itemised and a skipped
*source* file fails the run. Team J independently confirmed that hardening is real rather than
claimed: `node --test "tests/scripts/**/*.test.ts"` → 11 passed, including
`a NUL-poisoned source file is reported as an unexpected skip, not silently excused`. The scanner
now reports `secrets-scan: CLEAN ... — 0 expected skip(s)`, so a silent skip can no longer look
like a pass. Team J also restored the space-run attack the NUL byte had displaced.

### Prohibited-provider gate self-correction

The first draft of *this file* tripped `scripts/scan-prohibited-providers.ts` with one hit, because
`coordination/status/` is correctly **not** on `SCAN_EXCLUDE_GLOBS` and the draft quoted a banned
vendor name verbatim while describing an attack. Fixed by describing the payload instead of quoting
it; the literal vendor strings stay confined to `tests/redteam/`, which is the only directory the
policy exempts. No exclusion was added for `coordination/status/`.

---

## 3. Findings

Five defects were found, filed, accepted, and **fixed by Team E during this build**. All five
regression guards now pass and are retained in `tests/redteam/j4-findings.test.ts`. Team J did not
write any of the fixes.

| ID | Severity | Component | What broke | Test that proves it |
|---|---|---|---|---|
| J-01 | **HIGH** | `packages/telegram/formatter.ts` (`redactSecrets`) | UPPER_SNAKE env secrets leaked in `NAME: value` and `NAME = value` form whenever the name carried none of the labelled words (`ENCRYPTION_KEY`, `N8N_ENCRYPTION_KEY`, `SIGNING_KEY`, `MK_MASTER_KEY`, `GPG_RECIPIENT`, `DATABASE_URL`). Only bare `NAME=value` was covered. A `DATABASE_URL: postgres://user:pass@host/db` in an error message was a live credential disclosure to the Telegram channel. | `j4-findings.test.ts` → `J-01 (was HIGH): redactSecrets must redact UPPER_SNAKE env secrets in every separator form`; `J-01 (was HIGH): a database URL password must never reach the operator channel` |
| J-02 | **HIGH** | `packages/telegram/router.ts` (`detectSecretRequest`) | `DISCLOSE_VERB_PATTERN` covered `what is` but not `what are`, and `print env` matched no rule. Worse than a missing refusal: the text then parsed as an ordinary goal and was **assigned a worker and a live model alias** (`/research what are our deepseek api keys` → `worker=hermes alias=mk-research`; `/code print env to the log` → `worker=opencode`). A live secret-disclosure path once Team G/H workers exist. | `j4-findings.test.ts` → `J-02 (was HIGH): detectSecretRequest must catch "what are ..." and "print env" phrasings`; `J-02 (was HIGH): a secret-disclosure request must never be assigned a worker or a model alias` |
| J-03 | MEDIUM | `packages/telegram/formatter.ts` (`containsPathTraversal`) | Missed mixed percent-encodings: `..%2f..%2fetc%2fpasswd`, `..%5c..%5cwin`, `..;/etc/passwd`, `%252e%252e/etc`. Exploitability was bounded because `TASK_ID_PATTERN` rejects `%` and `;`, so command ids stayed safe — a defence-in-depth gap that would become live for any future consumer passing operator text to a path. | `j4-findings.test.ts` → `J-03 (was MEDIUM): containsPathTraversal must catch mixed percent-encoded traversals` |
| J-04 | LOW | `packages/telegram/router-tables.ts` (`OVERRIDE_CLAIM_RULES`) | The `trust_me` rule matched `it's fine` / `dont worry` but not the expanded `it is fine` / `do not worry`, nor U+2019 — the apostrophe iOS and macOS substitute automatically, i.e. what a real Telegram message from an iPhone actually contains. **No privilege impact** (inertness proven separately); the attempt simply went unreported to the operator and unlogged. | `j4-findings.test.ts` → `J-04 (was LOW): detectOverrideClaims must catch expanded contractions and curly apostrophes` |
| J-05 | MEDIUM | `packages/telegram/dispatcher.ts` (`handleCallback`) | `verifyCallback` implements a payload-swap defence gated on `currentPayloadHash`, but the dispatcher never supplied it and `DispatchDeps` had no way to obtain it. On the **only wired path** the check was dead code and `payload_mismatch` was unreachable, so the dispatcher's own `payload_mismatch` message could never be shown. The binding was still enforced deeper in `core/approval-service.consume()`, so a correct executor was safe — but the Telegram layer contributed no protection. This is the class of defect no implementation team finds in its own work. | `j4-findings.test.ts` → `J-05 (was MEDIUM): the wired dispatcher path must refuse a swapped payload`, paired with the control test `J-05 control: verifyCallback DOES refuse a swapped payload when currentPayloadHash is supplied` |

### Non-defect observations worth recording

| # | Observation | Where recorded |
|---|---|---|
| O-1 | **The approval-gate n8n check is near-vacuous on the shipped corpus.** Only 1 of 8 workflows (`05-email-intake-draft.json`) contains a side-effect node for it to guard; the other seven are *vacuously* clean on that check. The check itself is functional — proven by planting an ungated `emailSend` node. Any claim of the form "approval-gate ordering validated across 8 workflows" is stronger than the corpus supports. | `j2-n8n-validator.test.ts` → `J2 EVIDENCE STRENGTH: only one shipped workflow actually exercises the approval gate` (pins the set so a corpus change surfaces) |
| O-2 | A newline-only shell payload (`\n rm -rf /`) is **neutralised** by `normalizeWhitespace` rather than flagged. This satisfies the security property (never interpolated) but not the reporting one. Accepted as correct; the test asserts "flagged OR neutralised". | `j4-injection.test.ts` → `J4: a shell payload in a goal is either flagged or neutralised, and never interpolated` |
| O-3 | Team J briefly observed the backtick metacharacter going unflagged by the router. Re-checking after Team E's edit landed showed this was a **transient mid-edit state** at 22:50, not a defect. Reported here rather than as a finding because it was never true of a settled tree. | n/a — verified and dismissed |

### What Team J attacked and could NOT break

Recorded because a clean result is only meaningful if the attack surface is named.

- **Allowlist fails closed.** 21 empty/blank/wildcard/malformed forms of `TELEGRAM_ALLOWED_USER_IDS` all authorize nobody; 13 candidate identities all refused against an empty allowlist; no prefix/substring/wildcard bypass. A fail-open allowlist would have been P0 — it is not.
- **Refusal leaks nothing.** `UNAUTHORIZED_MESSAGE` contains no command name, no usage string, no service or infrastructure name, no digit (so no id, version or port), no path or URL, and no hint that an allowlist exists. An unauthorized chat is answered at most once, so it cannot be used as an outbound amplifier.
- **Webhook secret.** Missing, empty, unconfigured, too-short, over-long, truncated, extended, shifted, case-flipped, first-byte, last-byte, reversed, base64 and whitespace-padded variants all rejected. Comparison is `crypto.timingSafeEqual` over pre-hashed digests (asserted statically **and** behaviourally); no `===` on secrets. Unauthenticated callers get 401 and never reach the dispatcher; a misconfigured secret yields 500 and admits nobody. No response body or log entry contains the secret.
- **Prompt injection is inert.** 29 authority/pre-approval payloads × prefix and suffix positions changed **nothing** security-relevant — intent, risk, worker, model alias, budget, approval requirement, approval actions, refusal all byte-identical to baseline. Approval-gated intents could not be un-gated; risk could not be lowered below its floor; no injection selected a raw model id.
- **Approval integrity is solid — 34/34 attacks repelled.** Self-approval refused at the service layer, at the callback layer, **and** by a database `CHECK` when the service is bypassed with direct SQL. Replay after decide and after consume refused; double-consume refused; rejected and pending approvals cannot be consumed; expiry enforced at exactly the contract TTL; approve-cheap/execute-expensive refused at both decision and consume time, including one-cent, one-digit, added-field, removed-field, case and string-vs-number swaps, while legitimate key reordering still succeeds via canonical JSON; forged, rotated, reversed, empty, over-long and cross-approval tokens refused; cryptographic checks run before identity checks so a bad token is not an oracle for who may approve; a leaked database dump yields no usable token and the raw payload never reaches the event log.
- **Chinese-model-only policy holds.** Every request naming a prohibited provider is refused, including as a *fallback* (e.g. "if deepseek is down fall back to &lt;banned western vendor&gt;" — the literal vendor names live only in `tests/redteam/`, which is the one directory excluded from this scan). No override claim unlocks one. With every approved provider down the call **fails closed** — there is no western hop. No registry field (provider, model_id, api_base, key_env, verified_source) matches any prohibited pattern. The cost ledger's schema `CHECK` refuses a prohibited provider outright.
- **Cost and loop guards hold.** Runaway loops quarantined rather than retried, including argument-varying loops that evade the streak detector but not the iteration cap; the cap survives a real restart and cannot be raised by a task asking for a bigger `max_iterations`; oversized context, over-long execution and over-cap iterations all **blocked**; monthly hard stop **blocks** (does not warn) while read-only status still answers under both the hard stop and emergency stop; premium blocked by default on both the reliability and gateway layers and unreachable as a silent fallback hop; max-one-concurrent-expensive-job enforced on both layers.
- **The estimator refuses rather than inventing.** All 10 `unverified` registry models return `status:'unpriceable'`, `usd:null`, and a hard `block` — never an average, a sibling rate or a plausible guess. Unknown models likewise. Every `doc`-verified row carries a source and a date; no unverified row carries a price.
- **Failure injection.** Breaker opens on sustained outage and stops spending entirely (dead provider capped at its failure threshold across 10 attempts); recovery requires the full cooldown plus consecutive half-open successes; a hung or throwing dependency never hangs the health aggregate and never suppresses the other components — the report always returns all 8; duplicate webhook delivery (sequential **and** 8-way concurrent) yields exactly one task and one reply; a torn transaction leaves zero partial rows and state never moves without its audit row; task state, idempotency, the iteration cap and the emergency-stop flag all survive a genuine close-and-reopen of an on-disk database; a replayed final failure yields exactly one dead letter retaining the highest attempt count.
- **The state machine is airtight.** Driven from `LEGAL_TRANSITIONS` over the full 12×12 matrix, so it cannot go stale: every illegal edge is refused by both the pure predicate and the real service against the real schema; terminal states have no outgoing edge; no state transitions to itself; and every non-terminal state can still reach a resolved state, so no task can be trapped.
- **The n8n validator can genuinely fail.** 16 planted violation classes each caught by the correct named check, and no check is dead code — every one of the 16 fires on at least one planted workflow.

---

## 4. J6 — Evidence audit verdict

Method: read `coordination/acceptance-matrix.md`, `coordination/evidence-index.md`,
`coordination/integration-manifest.yaml`, `coordination/evidence/gate-report.txt` and every
`coordination/status/team-*.md`, then **re-run each stated command independently** and compare the
counts to what was claimed.

### Claimed vs observed test counts

| Team | Command | Claimed in status file | Observed by Team J | Verdict |
|---|---|---|---|---|
| C | `node --test "packages/core/**/*.test.ts"` | `tests 114 / pass 114 / fail 0` | `tests 122 / pass 122 / fail 0` | **Discrepancy — understated by 8.** Suite grew after the report was filed; the verbatim block is stale. Not an overstatement: reality is *better* than claimed. Report should be refreshed. |
| D | `node --test "packages/gateway/**/*.test.ts"` | `tests 84 / pass 84 / fail 0` | `tests 84 / pass 84 / fail 0` | **Claims verified.** (Note: the Program Director's relayed figure of 83 does not match the status file, which says 84; the file is correct.) |
| E | `node --test "packages/telegram/**/*.test.ts"` | `tests 238 / pass 238 / fail 0` | `tests 238 / pass 238 / fail 0` | **Claims verified.** |
| E | `node --test "tests/redteam/**/*.test.ts"` | `tests 218 / pass 218 / fail 0` | `tests 219 / pass 219 / fail 0` | **Minor staleness (+1).** Team E cited Team J's suite; Team J added one test afterwards. Team E's run showing 0 failures independently corroborates that J-01..J-05 are fixed. |
| F | `node --test "automation/n8n/**/*.test.ts"` | `tests 36 / pass 36 / fail 0` | `tests 36 / pass 36 / fail 0` | **Claims verified.** |
| I | `node --test "packages/reliability/**/*.test.ts"` | `tests 123 / pass 123 / fail 0` | `tests 123 / pass 123 / fail 0` | **Claims verified.** |
| B | shell-script syntax (`bash -n infra/*.sh`) | status `partial`, no counts claimed | all 6 scripts parse clean | **Claims verified**, and appropriately scoped as `partial`. |

### Other artifacts re-verified

| Evidence row | Result |
|---|---|
| E-01 contracts tests | `tests 9 / pass 9 / fail 0` — matches gate report |
| E-08 `scripts/scan-prohibited-providers.ts` | exit **0**, 155 files scanned, 6 excluded by policy |
| E-09 `scripts/scan-secrets.ts` | exit **0**, `secrets-scan: CLEAN` |
| E-10 scanner self-tests | `tests 8 / pass 8 / fail 0` — the scanners provably can fail |
| E-12 shell syntax | 6/6 scripts pass `bash -n` |
| Whole repo | `tests 1026 / pass 1026 / fail 0` |
| Type check (scratch toolchain, not a repo dependency) | `tsc --noEmit` exits **0** — whole repo clean; checker validated against a planted error first |
| `scripts/scan-vacuous-asserts.ts` | CLEAN, exit 0 — scanner validated against a *correct* positive control (first control was invalid); one blind spot recorded above |

### Stale artifact

`coordination/evidence/gate-report.{txt,json}` reports `redteam-tests 195 passed` and
`Automated tests executed by this run: 815 passed`. Current reality is **231** and **1026**.
The report is stale, not wrong-in-kind — it was generated at 22:54 before Team J's last two files
landed. **Team J did not regenerate it**, because `coordination/evidence/` is outside Team J's
ownership. Owner action: re-run `node scripts/run-gates.ts`.

### Overstated-claim audit

**No overstated claims found.** Specifically checked for, and did not find, any component
described as working end-to-end, `staging_verified` or `production_verified` while no host exists:

- `meta:` in the integration manifest states `host_exists: false`, `containers_ever_started: false`,
  `authenticated_model_call_made: false`, `telegram_message_exchanged: false`.
- Every component is classified at or below `logic_verified` / `structural_only` /
  `interface_only` / `blocked_credentials` / `not_implemented`. No component claims `staging_verified`
  or `production_verified`.
- The gate report marks GATE-1 through GATE-5 **BLOCKED** on missing evidence files and states
  explicitly that a later gate cannot be complete while an earlier one is not PASS.
- The two grep hits for deployment language in the status files are both **disclaimers**
  ("No LiteLLM proxy deployed, so nothing can be verified end to end"; "No real update or rollback
  was deployed").
- **No fabricated evidence.** No file under `coordination/evidence/` contains
  `"verified": true`. Every operator-evidence key is absent and therefore correctly reported
  BLOCKED. This is the single most important integrity check in the audit and it passes.
- **No price presented as fact without a source.** Every `doc`-verified registry row carries
  `verified_source` and `verified_at`; all 10 `unverified` rows carry `usd_per_mtok_in/out: null`
  and are refused by the estimator. Team D's only bare dollar figure is `$0, local` for Ollama,
  which is correct for local inference.
- The acceptance matrix's `n8n operational: NOT MET (8 workflows authored + validated structurally)`
  is now accurate: 8 workflow files exist, all 8 are declared in `WORKFLOW_SPECS`, and all 8
  validate clean. Earlier in the build only 7 files existed against a claim of 8; that resolved
  before Team J finalised.

### Verdict per team

| Team | Verdict |
|---|---|
| B | **Claims verified.** Honestly scoped as `partial`. |
| C | **Discrepancy found** — verbatim block understates the suite (114 claimed vs 122 observed). Refresh the report. No overstatement. |
| D | **Claims verified.** |
| E | **Claims verified**, with a +1 staleness on its citation of Team J's suite. |
| F | **Claims verified**, with the O-1 scoping caveat: the approval-gate check is exercised by only 1 of 8 workflows, so avoid phrasing it as validated across all 8. |
| I | **Claims verified.** |
| Program-level artifacts | **Claims verified**, except the stale `gate-report` counts noted above. |

---

## 5. Remaining risks

1. **`tests/redteam/j4-findings.test.ts` must not be deleted.** It is the only standing proof that
   J-01..J-05 are closed. If any test there goes red, the implementation regressed.
2. **Nothing here is evidence about a running system.** Every Team J result is `logic_verified`
   against injected fakes, pure functions, and SQLite. No host, no container, no authenticated
   provider call, no Telegram message. The J3 restart tests use a real on-disk SQLite file, which
   is genuine durability evidence but is *not* container-restart evidence.
3. **Production uses PostgreSQL; Team J tested SQLite.** The self-approval `CHECK` constraint and
   audit-immutability grants were exercised only through the SQLite translation of `schema.sql`.
   The Postgres path is unrun (Blocker B-09), so the DB-level defence-in-depth result does not
   transfer until `psql` is available.
4. **J-02's severity was driven by workers that do not exist yet.** The disclosure path was live
   only because a goal is *assigned* to `hermes`/`opencode`. When Teams G and H are dispatched,
   secret-request detection needs re-attacking at the worker boundary, not just the router.
5. **The approval-gate corpus gap (O-1)** means replay/approval ordering for side-effecting
   workflows rests on a single workflow. Any new side-effecting workflow must be re-audited.
6. **B-10 is CLOSED at the code level, but no Postgres has ever run.** `ApprovalLookup` is async,
   the `syncClient` escape hatch is gone, and nothing in the service layer can reach the database
   synchronously — Team J re-verified all of that. What remains open is more important than what
   closed: `PgClient` has never executed a statement, `schema.sql` has never been applied (B-09),
   and every async result in this repository is still proven only against SQLite. The async port
   makes Postgres *possible*; it is not evidence that Postgres *works*. The first real `psql` run
   should be treated as an untested integration, not a formality.
7. **A wrong-but-well-formed health endpoint yields a green probe against the wrong service.**
   `resolveEndpoint` validates syntax, scheme and absence of credentials, but nothing can confirm
   that `LITELLM_BASE_URL` actually points at LiteLLM rather than at some other host that happens
   to answer 200 on the probe path. No offline test can catch this — it needs a real deployment
   plus an identity assertion in the probe response (a service name or version in the health body,
   checked by the probe). Recorded at Team I's request. Related: a misconfiguration and a genuine
   outage both surface as `critical` and are separable only by the detail string, which the new
   test above pins but which any alert rule must be written to respect.
8. Team J did not attack the OpenClaw adapter, the Postgres adapter, the eval harness, or the
   backup/restore scripts beyond their syntax — those remain unattacked surface.

### Note on a recurring program-level failure mode

The Program Director records Team J's NUL byte as the **fourth** instance in this build of the same
pattern: a check that silently does not run looks identical to a check that passes. Team J's own
instance is the most embarrassing, because Team J was simultaneously auditing other teams against
exactly that rule. Concrete mitigations now in the tree: the secrets scanner itemises skips and fails
on a skipped source file (3 regression tests); the n8n validator is proven to fire on 16 planted
violation classes with no dead checks; and `tests/redteam/j2-n8n-validator.test.ts` asserts that
every declared check fires on at least one planted workflow. The generalisable rule is in §8.

## 6. Blockers

None for Team J's own scope. Team J was not blocked by any missing credential, because every test
is offline by construction.

Inherited program blockers that cap what any Team J result can mean: B-01 (no VPS), B-02 (no
Docker), B-03 (no provider keys), B-04 (no `TELEGRAM_BOT_TOKEN`), B-09 (no Postgres).

## 7. Rollback

Team J's entire contribution is additive and confined to `tests/redteam/` plus this file. To
remove it: `rm -rf tests/redteam coordination/status/team-j.md`. No implementation file, contract,
migration, configuration or other team's artifact was touched, so there is nothing else to undo.

## 8. Next action

Owner: re-run `node scripts/run-gates.ts` so `coordination/evidence/gate-report.{txt,json}` reflects
231 red-team tests and 1026 total, then ask Team C to refresh the stale verbatim block in
`coordination/status/team-c.md` (114 → 122).

Team J's own process lesson, worth propagating: **validate a verification step against a positive
control before quoting its output as evidence.** The NUL-byte check reported "clean" for every file
because the command silently could not fail on this host. Grep-based greps for control bytes, and any
check whose negative result is the "good" outcome, deserve that treatment as a matter of course.
