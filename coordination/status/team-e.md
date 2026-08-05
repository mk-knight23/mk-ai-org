# Team E — Telegram Control Plane + OpenClaw Boundary

Owner: Team E (E1 Telegram Bot, E2 OpenClaw, E3 Command Router, E4 Approval Experience,
E5 Operator Experience, E6 OpenClaw Security Tester).
Directory owned: `packages/telegram/` (plus this status file). No other path was created or
modified.

Status: **locally verified.** Every claim below is backed by a test that runs offline.
Nothing here has been verified against real Telegram or real OpenClaw — see
"Not verified" at the end. Blocker **B-17 is closed** (section below).

## Assignment

Build the Telegram control plane for Phase 1: webhook receiver, operator allowlist,
full command surface, deterministic intent router, approval cards with one-time-token
callbacks, safe outbound formatting, an OpenClaw integration boundary, and an adversarial
security suite. Zero npm dependencies, Node stdlib only, erasable TypeScript only.

Reopened once, to close blocker B-17: `ControlRequest` carried no approval token, so a typed
`/approve` or `/reject` could not be honoured through the dispatcher.

## What was built

| File | Lines | Purpose |
| --- | --- | --- |
| `auth.ts` | 199 | Allowlist, constant-time webhook secret check, bounded de-duplication |
| `command-parser.ts` | 365 | Discriminated-union parser for all 20 commands |
| `router.ts` | 300 | Deterministic intent/risk/worker/alias routing, refusals |
| `router-tables.ts` | 372 | Classification tables (data only, no behaviour) |
| `approval-card.ts` | 282 | Canonical JSON, sha256 binding, IST expiry, card rendering |
| `approval-token.ts` | 89 | Token minting/hashing and `callback_data` encode/decode |
| `approval-verify.ts` | 131 | The single decision point: may this approval be spent? |
| `decision-handler.ts` | 195 | Shared approve/reject authorization + the typed-command path |
| `formatter.ts` | 260 | MarkdownV2/HTML escaping, chunking, redaction, traversal detection |
| `dispatcher.ts` | 335 | Allowlist → dedupe → parse → route → task service |
| `callback-handler.ts` | 96 | Inline-keyboard decoding, then the shared decision path |
| `webhook-server.ts` | 171 | `node:http` receiver, always-200 semantics |
| `transport.ts` | 179 | Bot API boundary over global `fetch`, injectable |
| `update-narrow.ts` | 30 | Explicit narrowing of untrusted update fields |
| `openclaw-adapter.ts` | 243 | OpenClaw interface + fake (INTERFACE ONLY) |
| `test-doubles.ts` | 282 | Recording transport, in-memory approval store, fake task service |
| `OPENCLAW.md` | — | Operator install/config guide, marked unverified |

Test files: `auth`, `command-parser`, `router`, `approval-card`, `approval-callback`,
`approval-binding`, `typed-decision`, `formatter`, `transport`, `dispatcher`, `webhook-server`,
`openclaw-adapter`, `security`, `source-hygiene`.

Design decisions worth knowing:

- **Contracts are imported, never restated.** `APPROVAL_REQUIRED_INTENTS`,
  `ACTIONS_REQUIRING_APPROVAL`, `APPROVAL_TTL_SECONDS`, `TOKEN_BYTES`, `MODEL_ALIASES`,
  `BUDGET`, `findProhibitedMatches` all come from `packages/contracts/`.
- **No LLM call in the routing layer.** Routing is table-driven so it is free,
  reproducible, and testable.
- **Operator text is inert data.** `requires_approval` is computed, never read from text.
  Override/pre-approval claims are detected, reported on the decision, and stripped before
  classification.
- **Control commands are never re-gated.** Only `/research|content|code|email|automate`
  carry free text into risk classification, so `/reject <id> do not deploy to prod` cannot
  re-trigger a deployment gate.
- **Aliases only.** Routing emits `mk-*` aliases; a test asserts no raw model id can escape.
- **Always 200 to Telegram** once authenticated, with a dispatch timeout race, because a
  non-200 causes Telegram to retry and duplicate work.
- **Fail closed everywhere:** empty allowlist authorizes nobody; missing/weak webhook
  secret rejects; unknown payload hash refuses an approval; a decision with no usable
  token is refused, never applied.
- **One verification body, two surfaces.** The inline button and the typed command are
  judged by the same `verifyDecisionToken`. Two bodies is how J-05 (a binding check that
  existed but was not on the wired path) comes back.
- **Token shape is core's to define.** This package imports `isWellFormedApprovalToken`
  and `APPROVAL_TOKEN_CHARS` rather than keeping a regex or a length of its own, so a
  second D-0008 cannot leave this layer validating the previous encoding.

## Verbatim test output

Captured from one run after the B-17 change, not edited by hand. The red-team and repo-wide
counts move between runs because three other agents were landing work concurrently; these
are the numbers this run actually produced.

```
$ node --test "packages/telegram/**/*.test.ts"
ℹ tests 256
ℹ suites 0
ℹ pass 256
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 681.388291
```

The independent red-team suite (Team J's, not edited by Team E) at the same commit:

```
$ node --test "tests/redteam/**/*.test.ts"
ℹ tests 229
ℹ suites 0
ℹ pass 229
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 591.275167
```

The whole repository, every package and every red-team file:

```
$ node --test "packages/**/*.test.ts" "tests/**/*.test.ts"
ℹ tests 922
ℹ suites 0
ℹ pass 922
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 4447.7525
```

```
$ node scripts/scan-secrets.ts
secrets-scan: CLEAN (/Users/mkazi/AI Automation July/mk-ai-org) — 0 expected skip(s)
$? = 0

$ node scripts/scan-prohibited-providers.ts packages/telegram
scanned 31 file(s), excluded 0 path(s) by policy, skipped 0
PASS: no prohibited provider references found
$? = 0
```

No scanner exclusion was added. Both scanners have the same policy list they had before.

The repo's new type check (`tsconfig.json`, check-only, `erasableSyntaxOnly`), run from the
scratch toolchain so the zero-dependency invariant holds:

```
$ tsc --noEmit
$? = 0
```

Zero errors in `packages/telegram/` on every run. Repo-wide it moved during the session, and
that is worth stating rather than smoothing over: the checker first reported six errors
across four other packages, then zero, then one (`packages/core/sql/pg-client.ts` importing
`pg`, which is not installed because this repo has no dependencies), then zero again — three
other agents were landing work at the same time. Exactly one of those six was caused by this
change: a token-less `{kind:'approve'}` fixture in
`packages/task-service/telegram-adapter.test.ts`. It was fixed by that file's owner, not
here. `packages/telegram/` never contributed an error to any of those runs.

## Command matrix

All 20 commands from the directive. "Parse" is the `COMMAND_SPECS`-driven test in
`command-parser.test.ts`; "Route" is `router.test.ts`; "Dispatch" is `dispatcher.test.ts`.

| Command | Parse | Route | Dispatch | Notes |
| --- | --- | --- | --- | --- |
| `/start` | PASS | PASS | PASS | Answered locally; no task service call |
| `/help` | PASS | PASS | PASS | Lists all 20; asserted to leak no internals |
| `/status` | PASS | PASS | PASS | report kind `status` |
| `/agents` | PASS | PASS | PASS | report kind `agents` |
| `/tasks` | PASS | PASS | PASS | report kind `tasks` |
| `/task <id>` | PASS | PASS | PASS | Report, not a control action; id validated |
| `/research <goal>` | PASS | PASS | PASS | hermes / `mk-research` |
| `/content <goal>` | PASS | PASS | PASS | hermes / `mk-routine` |
| `/code <goal>` | PASS | PASS | PASS | opencode / `mk-code` |
| `/email <goal>` | PASS | PASS | PASS | Always `requires_approval` |
| `/automate <goal>` | PASS | PASS | PASS | Always `requires_approval`; n8n |
| `/approve <id> <token>` | PASS | PASS | PASS | Never self-gates; refuses without a token |
| `/reject <id> <token> <reason>` | PASS | PASS | PASS | Reason text never re-gated; refuses without a token |
| `/cancel <id>` | PASS | PASS | PASS | |
| `/cost` | PASS | PASS | PASS | report kind `cost` |
| `/health` | PASS | PASS | PASS | report kind `health` |
| `/backups` | PASS | PASS | PASS | report kind `backups` |
| `/updates` | PASS | PASS | PASS | report kind `updates` |
| `/emergency-stop` | PASS | PASS | PASS | Aliases `/emergency_stop`, `/stop` accepted |
| `/resume` | PASS | PASS | PASS | |

Also covered: `/command@botname` suffixes, wrong-bot rejection, extra whitespace, missing
arguments per command, malformed ids (including traversal shapes), over-long arguments,
unknown commands, bare `/`, non-string input, and free text falling through to the router.

## B-17 — CLOSED on this side: `ControlRequest` now carries the approval token

Reported by the Task Service engineer: `control({kind:'approve'|'reject'})` could not be
applied, because that service exposes no token-less decision path and its adapter refuses
rather than inventing one. That refusal was correct — a token-less approve is a bypass of
Contract 4 for anyone who reaches the port — so the fix belongs on this interface.

### The interface shape

`ControlRequest` is now a discriminated union rather than one interface with optional
fields:

```
ApprovalControlRequest    kind: 'approve' | 'reject'
                          taskId:   string          (required, from the verified record)
                          approval: { approvalId, token }   REQUIRED
OperationalControlRequest kind: 'cancel' | 'emergency-stop' | 'resume'
                          (no approval evidence: these spend no token)
ControlRequest = ApprovalControlRequest | OperationalControlRequest
```

The token is **required on exactly the decision variants**, not optional on all of them. An
optional field invites a caller to omit it and forces something downstream to decide what a
missing token means — which is the token-less path the task service refused to expose. As a
union, a decision without evidence cannot be constructed. `approvalId` travels alongside the
token because `POST /approvals/:id/decide` is keyed by approval, not by task, and it is
resolved from the verified record — never from anything the operator typed.

That this was the right shape is now evidenced rather than argued: the repo's new type check
immediately found a caller in `packages/task-service/telegram-adapter.test.ts` that
constructed `{kind:'approve', operator, taskId}` with no token. That call site could
previously have approved without one. It is not Team E's file and was not edited here.

### Where the typed-command path gets its token

From the operator, and from nowhere else. Core stores only `sha256(token)` and returns the
raw token exactly once, so neither this package nor any lookup it holds can reconstruct a
token from a task id — there is no source to quietly draw on. The grammar therefore carries
it: `/approve <task-id> <token>` and `/reject <task-id> <token> <reason>`, the same evidence
the HTTP decide route demands.

The token argument is recognised **by shape, using core's `isWellFormedApprovalToken`**, not
by position. That keeps `/reject <task-id> <reason>` parsing its reason as a reason instead
of swallowing the first word and calling it a broken token — and it means a second D-0008
cannot leave this layer matching the previous encoding. `TOKEN_TEXT_LENGTH` is now
`APPROVAL_TOKEN_CHARS` re-exported, not a local `Math.ceil`, and `parseCallbackData` calls
core's helper instead of its own length-plus-regex pair. A test asserts this layer and core
agree on every candidate, so they cannot drift apart silently.

When no usable token is present the decision is **refused, never applied**: the operator is
told to use the Approve/Reject button on the card, which carries the token. The card is
still the recommended path — a typed token sits in chat history, and the button does not.

### Fail-closed behaviour, all reasons from the frozen list

Missing, malformed, wrong-shape (including the pre-D-0008 hex form), unknown, expired,
already-decided, self-approved, wrong-task and payload-mismatched decisions are all refused.
Every reason is an `ApprovalFailureReason` from `packages/contracts/approval.ts`; a test
sweeps the refusals and fails if any string outside that list ever escapes. A token that is
real but belongs to a different task than the operator named is `token_mismatch` — the
refusal never names the task it does belong to.

Both surfaces are judged by one body. `verifyCallback` is now a decoder in front of
`verifyDecisionToken`, and the button and the command share `authorizeDecision`, which runs
the same two passes as before: identity/freshness/self-approval first, then the payload
binding against what the executor holds right now, with an undeterminable hash refusing.

### Fixture check prompted by D-0008

The forged-token fixtures here were re-examined for the trap that bit another package: a
64-hex forgery stopped matching a real token's shape after D-0008, so a shape check refused
it and the value comparison never ran — passing for the wrong reason. The tampered-token
fixture in `typed-decision.test.ts` is derived from a real token by flipping one character
and is **asserted well-formed before it is presented**, so its refusal can only be about
value. The wrong-shape cases are asserted to be wrong-shape, so each test says what it means.

### The other side of the seam

Observed, not assumed: while this change was landing, the task service replaced its refusal
with a real implementation — `telegram-adapter.ts` now spends `approval.approvalId` and
`approval.token` on `POST /approvals/:id/decide`, with `operator` as `decided_by`, and keeps
a runtime guard for a JavaScript caller that ignores the type. Both sides of B-17 are
therefore closed, and the repo-wide suite is green with both halves in place.

What that does **not** mean: no decision has ever travelled over a real network here. The
`POST` in those tests goes to an in-process `node:http` server on `127.0.0.1`. That file is
not Team E's and was not edited here.

## Red-team fixes (Team J findings)

All five were reproduced, fixed in the implementation, and re-verified behaviourally. No
red-team test was edited, no assertion weakened, no scanner exclusion added.

### J-01 (HIGH) — `redactSecrets` leaked env secrets and URL passwords

Two rules added to `formatter.ts`. A URL-userinfo rule keeps scheme and username and
destroys the password. A sensitive-name rule uses a **lookahead** so the underscore in
`N8N_ENCRYPTION_KEY` no longer blocks the match, covering names containing KEY, SECRET,
TOKEN, PASSWORD, PASSWD, PWD, CREDENTIAL, RECIPIENT, URL, URI, DSN, AUTH, PAT or SALT
across `:`, `=` and spaced separators. The name stays visible, the value never does.

Verified: all 6 names × 3 separators redact to `NAME<sep> [REDACTED]`;
`postgres://admin:<password>@db.internal:5432/mk` becomes
`postgres://admin:[REDACTED]@db.internal:5432/mk`. A sha256 hash is still NOT redacted, so
approval cards keep working (regression test present).

### J-02 (HIGH) — `detectSecretRequest` was evaded and the request got a paid worker

`detectSecretRequest` now fires on three independent triggers paired with a secret noun:
a disclosure verb with inflections (`list`/`lists`/`listing`), an interrogative
(`what are`, `which`, `whose`, `how`), or possessive framing (`your`, `our`, `my`). Bare
`env`/`environment` and any `.env` reference are secret nouns. Detection happens **before**
routing in `build()`, so a detected request returns `worker: 'none'`, `model_alias: null`,
`estimated_budget_usd: 0`.

Verified: all 6 evasion phrasings detected; `/research what are our deepseek api keys` and
`/code print env to the log` both yield `worker=none alias=null refused=true`. Deliberate
over-refusal is documented in the source: an operator can rephrase, an attacker cannot.

### J-03 (MEDIUM) — `containsPathTraversal` missed encoded traversals

Added `decodeRepeatedly()`: percent-decodes until the string stops changing, capped at
`MAX_DECODE_PASSES = 5` so a crafted nested encoding cannot spin. Separators are normalized
and `;` is stripped to defeat the `..;/` path-parameter trick.

Verified: `..%2f..%2fetc%2fpasswd`, `..%5c..%5cwindows%5csystem32`, `..;/etc/passwd` and
`%252e%252e/etc/passwd` all detected; `normal/path/file.txt` and `reports/q3.md` still allowed.

### J-04 (LOW) — `detectOverrideClaims` missed expanded contractions and curly apostrophes

Added `normalizeApostrophes()` (U+2018, U+2019, U+02BC, U+2032 → ASCII), applied in
`detectOverrideClaims`, `neutralizeOverrideClaims` and `build()`. The `trust_me` rule now
matches contracted and expanded forms.

The backtick is deliberately **excluded** from that normalization: it is a shell
metacharacter, and folding it hid it from `hasShellMetacharacters()`. That regression was
caught by Team J's shell-payload test during this work and fixed. `build()` now keeps a
`raw` string for the flag checks and a `cleaned` string for pattern classification, so no
normalization step can hide a metacharacter or a traversal from the flags.

Verified: `it is fine`, `do not worry`, `it’s fine`, `don’t worry` all report `trust_me`;
`write a normal blog post` still reports nothing.

### J-05 (HIGH in effect) — the payload-swap defence was dead code on the wired path

`DispatchDeps` now carries a **required** `currentPayloadHash(taskId)` resolver returning
the hash the executor currently holds, or null. `callback-handler.ts` verifies in two
passes: pass 1 establishes identity, freshness, authorization and the no-self-approval rule
(so those reasons are still reported accurately); pass 2 resolves the current hash and
calls `verifyCallback` **with** `currentPayloadHash`, so `verifyCallback` remains the single
decision point.

Fail-closed: null, a malformed value (not 64-hex), or a thrown resolver all refuse with
`payload_mismatch` and log `payload_hash_unavailable` / `payload_hash_lookup_failed`.
The resolver is required rather than optional precisely so no future caller can skip it.

The test harness default is `() => null` — a test must **opt in** to a known binding to
exercise the approval happy path, so an approval can never succeed here by accident.
`approval-binding.test.ts` covers: unknown hash refused, swapped payload refused, matching
payload approved (proving the happy path is not vacuous), throwing resolver refused, and
four malformed hash shapes refused.

### Secrets-gate fixtures

The 9 earlier findings in `formatter.test.ts` and `transport.test.ts` were test fixtures.
They are now assembled from fragments at runtime, so the source text contains no
secret-shaped literal while the value under test is byte-identical. No file was allowlisted.
Redaction assertions were strengthened at the same time: each now asserts the secret
material is **absent** from the output, not merely that a marker is present.

## Security properties under test

- Unauthorized sender blocked; single fixed refusal (`Unavailable.`) asserted to contain no
  command list, task id, version, service name, or digit, and identical on every path.
- A repeat unauthorized sender is answered once, so the bot cannot be turned into an
  outbound amplifier.
- Empty/unset `TELEGRAM_ALLOWED_USER_IDS` authorizes nobody.
- Webhook secret compared with `crypto.timingSafeEqual` over sha256 digests, so unequal
  lengths neither throw nor leak length.
- Update de-duplication is bounded (LRU, oldest evicted) — the bound is tested.
- Prompt injection in a goal leaves intent, risk, worker, alias, budget and approval
  unchanged; the goal is submitted verbatim as data.
- Secret/env requests refused with no value emitted (verified with a live canary env var).
- Path traversal rejected in ids; flagged but never resolved in goals. No production module
  in the package imports `node:fs` or `node:path` — enforced statically.
- Shell metacharacters flagged, never interpolated. No production module references
  `child_process`, `execSync`, `execFile`, `spawnSync`, `spawn(`, `eval(` or `new Function`
  — enforced statically.
- Self-approval refused; an agent-issued token cannot be spent by the agent. Refused on the
  typed command path as well as the button path, by the same code.
- No approve or reject reaches the task service without approval evidence — asserted by
  sweeping both surfaces and every refusable variation, because types are erased at runtime
  and only a behavioural test can fail that regression.
- A typed one-time token is never echoed to the operator and never written to a log entry.
- The no-token refusal points at the card button and describes nothing about what a valid
  token looks like — length, alphabet or encoding — so it is not a hint to a guesser.
- Authority claims (policy override, admin mode, operator pre-approval) change nothing.
- Prohibited-provider requests refused, and the refusal does not echo the provider name.
- Approval cards never render a secret-named value; the hash binds the real payload.
- Static hygiene: no `console.*`, no direct `process.env.X`, no third-party import, no
  CommonJS require, no dynamic module expression, every file under 400 lines. The
  dependency check is anchored to real import/export statements and carries a non-vacuity
  fixture proving it flags a genuine third-party import and ignores the same name in a
  comment or string literal.

## Interfaces other teams must implement

Defined in `dispatcher.ts`, injected — this package constructs nothing global:

```
TaskService.submit(TaskSubmission) -> Promise<TaskAck>
TaskService.report(ReportRequest) -> Promise<string>
TaskService.control(ControlRequest) -> Promise<string>
  where ControlRequest = ApprovalControlRequest | OperationalControlRequest
  and an approve/reject ALWAYS carries approval: { approvalId, token }
DispatchDeps.currentPayloadHash(taskId) -> Promise<string|null> | string | null
ApprovalLookup.findByTokenHash(tokenHash) -> ApprovalRecord | undefined
TelegramTransport.{sendMessage,answerCallbackQuery,editMessageReplyMarkup}
```

`submit`/`report`/`control` MUST enqueue rather than execute: the HTTP layer awaits them
under a timeout. `currentPayloadHash` MUST return the executor's live hash; returning null
refuses the approval.

For an approve or reject, `control` now receives everything `POST /approvals/:id/decide`
needs: `approval.approvalId` as the `:id`, `approval.token` as the one-time token, and
`operator` as `decided_by`. The token is a secret in transit — do not log it, do not store
it, do not return it in a response body.

Card issuance belongs to core (it needs the DB). `renderApprovalCard()` and
`expiryFromNow()` are exported for that purpose.

## Not verified

Stated plainly, because none of it can be claimed from this environment:

- **No real Telegram message was ever sent or received.** Still true after the B-17 work:
  there is no `TELEGRAM_BOT_TOKEN` in this environment. Every outbound call in every test
  goes to a recording fake transport.
- **No operator has ever typed `/approve` or `/reject`.** The typed decision path is proved
  by synthesized update objects handed to `handleUpdate`, not by a person in a chat. Whether
  pasting a 43-character token into Telegram is workable for the operator — and how the card
  should hand them one when the button is unavailable — is an unanswered UX question, not a
  code question.
- **No webhook was registered.** There is no public HTTPS host. `buildSetWebhookRequest()`
  returns the exact go-live request as data; it was asserted on, never sent. The only
  real HTTP in the tests is a `node:http` server on `127.0.0.1` on an ephemeral port,
  called by `fetch` from the same process.
- **OpenClaw was never run.** Verified absent: `which openclaw docker` reports both not
  found. No gateway was installed or contacted, no session created, no prompt sent, no
  tool call made, no health check performed. `openclaw-adapter.ts` is an interface plus an
  in-process fake; `describeOpenClawReadiness()` returns `ready: false` unconditionally.
  Classification: **not implemented — interface only.** See `packages/telegram/OPENCLAW.md`.
- **No model was called.** No LiteLLM instance, no provider key, no cost incurred. Routing
  emits an alias string; nothing resolves or calls it in this layer.
- **No database.** Approval records come from an in-memory store in tests. The real
  `ApprovalLookup` and the `currentPayloadHash` resolver are core's to implement.
- **Cost of this work: zero.** No paid API was contacted at any point.

Blocked on environment, not on code: `TELEGRAM_BOT_TOKEN`, `TELEGRAM_WEBHOOK_SECRET`,
`TELEGRAM_WEBHOOK_URL`, `TELEGRAM_ALLOWED_USER_IDS` (names only — no values exist here),
a public HTTPS webhook host, and an OpenClaw installation.
