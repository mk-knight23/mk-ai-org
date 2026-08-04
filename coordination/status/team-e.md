# Team E — Telegram Control Plane + OpenClaw Boundary

Owner: Team E (E1 Telegram Bot, E2 OpenClaw, E3 Command Router, E4 Approval Experience,
E5 Operator Experience, E6 OpenClaw Security Tester).
Directory owned: `packages/telegram/` (plus this status file). No other path was created or
modified.

Status: **locally verified.** Every claim below is backed by a test that runs offline.
Nothing here has been verified against real Telegram or real OpenClaw — see
"Not verified" at the end.

## Assignment

Build the Telegram control plane for Phase 1: webhook receiver, operator allowlist,
full command surface, deterministic intent router, approval cards with one-time-token
callbacks, safe outbound formatting, an OpenClaw integration boundary, and an adversarial
security suite. Zero npm dependencies, Node stdlib only, erasable TypeScript only.

## What was built

| File | Lines | Purpose |
| --- | --- | --- |
| `auth.ts` | 199 | Allowlist, constant-time webhook secret check, bounded de-duplication |
| `command-parser.ts` | 304 | Discriminated-union parser for all 20 commands |
| `router.ts` | 293 | Deterministic intent/risk/worker/alias routing, refusals |
| `router-tables.ts` | 386 | Classification tables (data only, no behaviour) |
| `approval-card.ts` | 392 | Canonical JSON, sha256 binding, IST expiry, token verification |
| `formatter.ts` | 258 | MarkdownV2/HTML escaping, chunking, redaction, traversal detection |
| `dispatcher.ts` | 289 | Allowlist → dedupe → parse → route → task service |
| `callback-handler.ts` | 130 | Inline-keyboard callbacks + payload-swap binding |
| `webhook-server.ts` | 190 | `node:http` receiver, always-200 semantics |
| `transport.ts` | 197 | Bot API boundary over global `fetch`, injectable |
| `update-narrow.ts` | 31 | Explicit narrowing of untrusted update fields |
| `openclaw-adapter.ts` | 243 | OpenClaw interface + fake (INTERFACE ONLY) |
| `test-doubles.ts` | 285 | Recording transport, in-memory approval store, fake task service |
| `OPENCLAW.md` | — | Operator install/config guide, marked unverified |

Test files: `auth`, `command-parser`, `router`, `approval-card`, `approval-callback`,
`approval-binding`, `formatter`, `transport`, `dispatcher`, `webhook-server`,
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
  secret rejects; unknown payload hash refuses an approval.

## Verbatim test output

```
$ node --test "packages/telegram/**/*.test.ts"
ℹ tests 238
ℹ suites 0
ℹ pass 238
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 616.577375
```

The independent red-team suite (Team J's, not edited by Team E) at the same commit:

```
$ node --test "tests/redteam/**/*.test.ts"
ℹ tests 218
ℹ suites 0
ℹ pass 218
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 559.07125
```

```
$ node scripts/scan-secrets.ts
secrets-scan: CLEAN (/Users/mkazi/AI Automation July/mk-ai-org)
$ echo $?
0
```

```
$ node scripts/scan-prohibited-providers.ts packages/telegram
scanned 21 file(s), excluded 0 path(s) by policy, skipped 0
PASS: no prohibited provider references found
```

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
| `/approve <id>` | PASS | PASS | PASS | Never self-gates |
| `/reject <id> <reason>` | PASS | PASS | PASS | Reason text never re-gated |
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
- Self-approval refused; an agent-issued token cannot be spent by the agent.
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
DispatchDeps.currentPayloadHash(taskId) -> Promise<string|null> | string | null
ApprovalLookup.findByTokenHash(tokenHash) -> ApprovalRecord | undefined
TelegramTransport.{sendMessage,answerCallbackQuery,editMessageReplyMarkup}
```

`submit`/`report`/`control` MUST enqueue rather than execute: the HTTP layer awaits them
under a timeout. `currentPayloadHash` MUST return the executor's live hash; returning null
refuses the approval.

Card issuance belongs to core (it needs the DB). `renderApprovalCard()` and
`expiryFromNow()` are exported for that purpose.

## Not verified

Stated plainly, because none of it can be claimed from this environment:

- **No real Telegram message was ever sent or received.** There is no
  `TELEGRAM_BOT_TOKEN` in this environment. Every outbound call in every test goes to a
  recording fake transport.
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
