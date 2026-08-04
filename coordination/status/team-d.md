# Team D — Chinese Model Gateway — Status

Agent: `team-d` (D1–D8) · Date: 2026-08-04 · Status: **implemented, locally verified**

---

## 1. Assignment

Build the Chinese-model gateway layer for Phase 1: a provider registry across DeepSeek,
Qwen/DashScope, GLM/Z.ai, Kimi/Moonshot, MiniMax and Baidu Qianfan; the alias→route
table; the LiteLLM gateway config generator; the P0 prohibited-provider policy gate;
pre-flight cost estimation with budget adjudication; and a provider-agnostic evaluation
harness. Zero npm dependencies, erasable TypeScript only, files under 400 lines.

**Owned paths:** `packages/gateway/**`, `scripts/scan-prohibited-providers.ts`,
`coordination/status/team-d.md`, `coordination/interface-contracts/model-policy.md`.
Nothing outside those paths was created or modified.

---

## 2. What was built

| File | Lines | Purpose |
|---|---|---|
| `packages/gateway/registry-data.ts` | 249 | 25 provider model rows: prices, context windows, source URL, read date, per-row caveat |
| `packages/gateway/provider-registry.ts` | 101 | `PROVIDER_MODELS`, `REGISTRY_NOTES`, `isPriceable`, `describeVerification`, integrity assertions |
| `packages/gateway/alias-routes.ts` | 176 | 9 alias chains, derived `ALIAS_ROUTES`, premium-reserve guard |
| `packages/gateway/litellm-config.ts` | 240 | Gateway config generator (CLI + importable) |
| `packages/gateway/litellm.config.yaml` | 472 | **Generated.** 25 deployments, fallback table, router settings, budget stanzas |
| `packages/gateway/yaml-emit.ts` | 143 | Hand-rolled block-style YAML writer + readback helpers |
| `packages/gateway/cost-estimator.ts` | 184 | Token→USD estimation, `judgeBudget`, `preflight` |
| `packages/gateway/eval-graders.ts` | 143 | Exact / JSON-shape / substring-rubric graders |
| `packages/gateway/eval-tasks.ts` | 187 | The 7 directive task fixtures |
| `packages/gateway/eval-harness.ts` | 219 | Pluggable client interface, runner, credential gate, reporter |
| `scripts/scan-prohibited-providers.ts` | 282 | **P0 policy gate.** CLI + importable |
| 6 test files | ~985 | 84 tests |

Regenerate the config with `node packages/gateway/litellm-config.ts`. A test fails if
the committed YAML drifts from the generator.

### Alias routing as implemented

| Alias | Primary | Fallbacks | Priceable today |
|---|---|---|---|
| `mk-fast` | zai `glm-4.7-flashx` | zai flash, deepseek flash | yes |
| `mk-routine` | deepseek `deepseek-v4-flash` | zai flashx, qwen flash | yes |
| `mk-research` | dashscope `qwen-long-latest` | qwen max, MiniMax | yes |
| `mk-code` | moonshot `kimi-k2.7-code` | kimi k2.6, glm-5.2 | yes |
| `mk-code-fallback` | zai `glm-5.2` | glm-4.7, deepseek pro | yes |
| `mk-reasoning` | zai `glm-5.2` | deepseek pro, glm-4.7 | yes |
| `mk-vision` | dashscope `qwen3-vl-plus` | qwen3-vl-flash | **no — blocked** |
| `mk-voice` | minimax `speech-2.8-hd` | speech-2.8-turbo | **no — blocked** |
| `mk-local` | ollama `qwen3:8b` | `qwen3:14b` | yes ($0, local) |

`premium` is `false` on all nine. `kimi-k3` and `kimi-k2.7-code-highspeed` are held as
premium reserves and asserted absent from every default chain.

---

## 3. Provider table — verification status per model

`doc` = price **and** context window read off the cited official page on 2026-08-04.
`unverified` = model id came from an official page, but no price was published
anywhere readable, so both rate fields are `null` and the model **cannot be
cost-estimated**. 15 of 25 rows are doc-verified; 10 are honestly unverified.

| Provider | Model id | Ctx tokens | $/Mtok in | $/Mtok out | Verification | Source |
|---|---|---|---|---|---|---|
| deepseek | `deepseek-v4-flash` | 1,000,000 | 0.14 | 0.28 | **doc** | api-docs.deepseek.com pricing |
| deepseek | `deepseek-v4-pro` | 1,000,000 | 0.435 | 0.87 | **doc** | api-docs.deepseek.com pricing |
| dashscope | `qwen3.7-max` | null | null | null | unverified | alibabacloud model-studio models |
| dashscope | `qwen3.7-plus` | null | null | null | unverified | alibabacloud model-studio models |
| dashscope | `qwen3.6-flash` | null | null | null | unverified | alibabacloud model-studio models |
| dashscope | `qwen-long-latest` | 10,000,000 | 0.072 | 0.287 | **doc** | alibabacloud qwen-long |
| dashscope | `qwen3-coder-next` | null | null | null | unverified | alibabacloud qwen-coder |
| dashscope | `qwen3-vl-plus` | null | null | null | unverified | alibabacloud vision |
| dashscope | `qwen3-vl-flash` | null | null | null | unverified | alibabacloud vision |
| zai | `glm-4.7-flash` | 200,000 | 0 (listed "Free") | 0 | **doc** | docs.z.ai pricing + glm-4.7 |
| zai | `glm-4.7-flashx` | 200,000 | 0.07 | 0.4 | **doc** | docs.z.ai pricing + glm-4.7 |
| zai | `glm-4.7` | 200,000 | 0.6 | 2.2 | **doc** | docs.z.ai pricing + glm-4.7 |
| zai | `glm-5.2` | 1,000,000 | 1.4 | 4.4 | **doc** | docs.z.ai pricing + glm-5.2 |
| moonshot | `kimi-k2.6` | 262,144 | 0.95 | 4 | **doc** | platform.kimi.ai chat-k26 |
| moonshot | `kimi-k2.7-code` | 262,144 | 0.95 | 4 | **doc** | platform.kimi.ai chat-k27-code |
| moonshot | `kimi-k2.7-code-highspeed` | 262,144 | 1.9 | 8 | **doc** | platform.kimi.ai chat-k27-code |
| moonshot | `kimi-k3` | 1,048,576 | 3 | 15 | **doc** | platform.kimi.ai chat-k3 |
| minimax | `MiniMax-M3` | null | 0.3 | 1.2 | **doc** | platform.minimax.io pricing-paygo |
| minimax | `MiniMax-M2.7` | null | 0.3 | 1.2 | **doc** | platform.minimax.io pricing-paygo |
| minimax | `speech-2.8-hd` | null | null | null | unverified | platform.minimax.io t2a reference |
| minimax | `speech-2.8-turbo` | null | null | null | unverified | platform.minimax.io t2a reference |
| qianfan | `ernie-4.0-turbo-8k` | null | null | null | unverified | intl.cloud.baidu.com quick-start |
| qianfan | `ernie-3.5-8k` | null | null | null | unverified | intl.cloud.baidu.com quick-start |
| ollama | `qwen3:8b` | null | 0 | 0 | **doc** | ollama.com/library/qwen3 |
| ollama | `qwen3:14b` | null | 0 | 0 | **doc** | ollama.com/library/qwen3 |

Caveats that materially affect budgeting (full text in `REGISTRY_NOTES`):

- **DeepSeek and Kimi prices are cache-MISS input rates.** Both vendors publish much
  lower cache-hit rates, so real spend can be well below the estimate. Conservative
  direction, deliberately.
- **DeepSeek warns a peak/off-peak policy is planned** (2x at peak) with no announced
  effective date. These numbers can move without notice.
- **`MiniMax-M3` pricing is tiered.** The recorded rates apply at ≤512k input tokens;
  the same page doubles them above 512k. **Long-input MiniMax jobs will
  under-estimate.**
- **`qwen-long-latest` prices are the China (Beijing) region figures.** The Singapore
  region was not separately published.
- **`glm-4.7-flash` is recorded at 0** because the vendor page lists that tier as
  "Free". Free-tier rate limits and availability were not verified — treat it as
  best-effort capacity, not guaranteed zero-cost.
- **MiniMax speech bills per character, not per token**, so a per-Mtok field cannot
  represent it honestly. Left null.
- **No dedicated Qwen OCR model id exists in the docs** — that URL 404s. `mk-vision`
  uses `qwen3-vl-flash` for OCR-ish work. Do not claim OCR-specialised behaviour.
- **`supports_tools` is `true` on only 3 of 25 rows** (`deepseek-v4-pro`, `kimi-k2.6`,
  `kimi-k3`) — the only ones whose tool-calling was demonstrated on an official page
  naming that exact id. `false` here means **not verified**, not "does not support".
  A test blocks any row claiming tool support without citing the page that proved it.

---

## 4. Verification performed

### Test suite — VERBATIM output

Command: `cd "/Users/mkazi/AI Automation July/mk-ai-org" && node --test "packages/gateway/**/*.test.ts"`

```
✔ alias table is structurally sound and covers every contract alias exactly once (4.035708ms)
✔ every alias has at least one fallback and every provider in every chain is allowed (0.288083ms)
✔ premium defaults to false everywhere (0.102083ms)
✔ no default chain reaches an expensive premium reserve model (0.119917ms)
✔ every model id in every chain resolves to a real registry row (0.102083ms)
✔ the directive mapping is implemented as specified (0.189625ms)
✔ mk-code and mk-code-fallback are different vendors so one outage cannot stall all code work (0.096917ms)
✔ mk-local never leaves the machine (0.071792ms)
✔ aliases whose primary has no published price are flagged, not hidden (0.205541ms)
✔ unknown alias lookups fail loudly (0.326791ms)
✔ prices a doc-verified model from its published rates (1.094625ms)
✔ scales linearly and rounds without losing small amounts (0.153917ms)
✔ a documented free tier prices at zero rather than being treated as unknown (0.21525ms)
✔ REFUSES to estimate when the model pricing is unverified (0.164792ms)
✔ an unpriceable estimate is a hard block, never an optimistic allow (0.407375ms)
✔ an unknown model id is unpriceable, not silently defaulted (0.193833ms)
✔ rejects nonsense token counts at the boundary instead of computing garbage (0.594417ms)
✔ a cheap routine job inside target is allowed (0.158583ms)
✔ emergency stop beats everything (0.136125ms)
✔ premium is disabled by default and requesting it blocks (0.194625ms)
✔ monthly hard stop blocks before any warning is considered (0.116292ms)
✔ concurrent expensive jobs are capped (0.116167ms)
✔ monthly and daily warning lines produce warn, not block (0.108833ms)
✔ exceeding the per-task target warns but still allows (0.190416ms)
✔ alias-level helpers agree with the routing table (0.203625ms)
✔ preflight blocks vision today because its price is unpublished (0.137708ms)
✔ preflight allows a cheap routine call (0.097042ms)
✔ the fixture set covers all seven directive task types exactly once (0.861125ms)
✔ the long-document fixture is actually long and hides its needle inside (0.13525ms)
✔ the graders accept correct answers on every task (3.726708ms)
✔ the graders reject wrong answers on every task — they really do grade (0.467792ms)
✔ a client that throws is recorded as an error, not a pass and not a fake latency (0.55725ms)
✔ latency is passed through from the client, never generated (0.455167ms)
✔ results resolve the alias to the model the routing table would actually use (0.397708ms)
✔ hosted key env names are NAMES for allowed providers only (0.309584ms)
✔ an empty or whitespace-only value counts as absent (1.178375ms)
✔ with no credentials the suite BLOCKS and never constructs a client (0.612541ms)
✔ a blocked report formats as BLOCKED and claims nothing about latency or scores (0.354709ms)
✔ with a credential present the suite does run the client (0.343959ms)
✔ exact grader normalises whitespace, case and trailing punctuation only (0.1105ms)
✔ json_shape grader scores partial credit but only passes on a full match (0.118875ms)
✔ json extraction survives fences and surrounding prose (0.131666ms)
✔ substring rubric honours the threshold and fails outright on forbidden content (0.126541ms)
✔ the emitted document round-trips every application alias as a model_name (0.950458ms)
✔ no router-internal fallback name collides with a real alias (0.461542ms)
✔ every fallback target exists in model_list (1.153167ms)
✔ the YAML contains zero prohibited provider references (1.726ms)
✔ no secret value reaches the YAML — only os.environ NAME references (0.653916ms)
✔ router settings carry a circuit breaker, a cooldown, retries and timeouts (0.412209ms)
✔ general_settings references the master key by env NAME (0.387208ms)
✔ per-worker virtual key budgets derive from the frozen budget contract (0.6745ms)
✔ every routed provider has a verified LiteLLM prefix and Qianfan is not routed (0.85425ms)
✔ deployment naming is stable (0.195042ms)
✔ the committed litellm.config.yaml is regenerated and in sync with the generator (0.341625ms)
✔ clean fixture directory passes and exits 0 (4.61325ms)
✔ planted western api base in a nested config is caught and exits 1 (1.551ms)
✔ catches banned model families across every text file type, not just hostnames (1.71825ms)
✔ catches leaked western credentials named the way credentials are actually named (0.903791ms)
✔ REGRESSION (underscore boundary): findProhibitedMatches catches <VENDOR>_API_KEY= shapes (0.306792ms)
✔ REGRESSION (no false positives): approved providers and longer words are not flagged (0.144958ms)
✔ hyphenated model families still match — patterns with internal literal delimiters work (0.600959ms)
✔ an excluded path is not reported and is counted as excluded (1.841208ms)
✔ binary content is skipped out loud, not silently (1.674792ms)
✔ exclude glob semantics (0.42775ms)
✔ the gateway package and the scripts directory are clean of prohibited references (85.492333ms)
✔ the real repository scan reaches the whole repo and skips nothing that Team D owns (55.377083ms)
✔ registry is structurally sound (1.770959ms)
✔ every provider on the allowed list has at least one model, and nothing else appears (0.272875ms)
✔ no registry row leaks a prohibited provider reference (1.786125ms)
✔ key_env holds env var NAMES only, never anything that looks like a value (0.562ms)
✔ unverified rows carry null pricing and verified rows carry a source and a date (0.459875ms)
✔ every model carries a caveat note that says what is not known (0.165291ms)
✔ a model claiming tool support cites the page that proved it (0.20825ms)
✔ spot check: DeepSeek flash pricing matches what the vendor page said (0.111542ms)
✔ spot check: MiniMax speech stays unpriceable because it bills per character (0.127ms)
✔ describeVerification surfaces provenance and refuses to invent a price (0.2725ms)
✔ findModel is exact and does not fuzzy-match (0.104625ms)
✔ emits scalars, nested maps and sequences in block style (1.186291ms)
✔ quotes anything that would otherwise change meaning in YAML (0.439459ms)
✔ renders sequences of maps with the dash on the first key (0.166625ms)
✔ comment keys render as comments and are not emitted as data (0.834792ms)
✔ empty collections are explicit rather than dangling (0.130917ms)
✔ refuses to serialise a non-finite number instead of writing garbage (0.3895ms)
✔ extractModelNames reads names back out of emitted text (0.287125ms)
ℹ tests 84
ℹ suites 0
ℹ pass 84
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 293.781583
```

Process exit code: **0**. No test was weakened or skipped to reach green. Two tests
failed on the first run; both were fixed at the source rather than in the assertion
(see §6).

### P0 scanner on the real repository — VERBATIM output

Command: `node scripts/scan-prohibited-providers.ts`

```
scanned 153 file(s), excluded 6 path(s) by policy, skipped 0
PASS: no prohibited provider references found
```

**Real exit code: 0.** The gate is **GREEN** repo-wide, and `skipped` is 0, meaning every
file in the repository was actually policy-scanned. It was RED earlier in this session on
two other teams' files; both were fixed by the Program Director (see §5). Team D's own
paths are additionally asserted clean by test: *"the gateway package and the scripts
directory are clean of prohibited references"*.

> The `153` file count is a snapshot, not a fixed fact — several teams were writing
> concurrently, and it rose from 133 to 153 during this session. The load-bearing parts
> of that line are `skipped 0` (nothing escaped the scan) and the `PASS` verdict.

### Config generation

`node packages/gateway/litellm-config.ts` → `wrote .../packages/gateway/litellm.config.yaml`
(472 lines). Zero prohibited matches and zero literal credentials in the output,
both asserted by test.

### Eval harness credential gate — VERBATIM output

Command: `node packages/gateway/eval-harness.ts`

```
BLOCKED: no credentials
reason: no provider credentials are present in the environment, so no request was sent and nothing was measured
missing env var NAMES: DASHSCOPE_API_KEY, DEEPSEEK_API_KEY, MINIMAX_API_KEY, MOONSHOT_API_KEY, QIANFAN_API_KEY, ZAI_API_KEY
no request was sent, no latency was measured, no score was produced
```

Exit code 3. No client was constructed.

### Unauthenticated reachability probes (no credential was sent)

| Endpoint | HTTP |
|---|---|
| `https://api.deepseek.com/v1/models` | 401 |
| `https://api.z.ai/api/paas/v4/models` | 401 |
| `https://api.moonshot.ai/v1/models` | 401 |
| `https://dashscope-intl.aliyuncs.com/compatible-mode/v1/models` | 401 |
| `https://api.minimax.io/v1` | 404 |
| `https://api.baiduqianfan.ai/v1` | 404 |

401 proves DNS + TLS + HTTP reachability and that the endpoint exists and requires
auth. 404 proves the host is reachable but that exact path is not a GET route. **This
is reachability evidence only. It is not proof that any model works.**

### Environment credential check (names only, no value read or printed)

All of `DEEPSEEK_API_KEY`, `DASHSCOPE_API_KEY`, `ZAI_API_KEY`, `MOONSHOT_API_KEY`,
`MINIMAX_API_KEY`, `MINIMAX_GROUP_ID`, `QIANFAN_API_KEY`, `OLLAMA_BASE_URL`,
`LITELLM_MASTER_KEY`: **UNSET**.

---

## 5. Cross-team findings — ALL RESOLVED as of 2026-08-04

Every finding Team D raised has been fixed. The repo-wide P0 gate is green, exit 0,
with 0 files skipped.

**F-1 — RESOLVED 2026-08-04 (owner: Agent 00, Program Director).**
`coordination/program-board.md:25` named a western vendor's env-var prefix in prose,
which the gate correctly flagged. Fixed at the source: the board line now *describes*
the harness variable names instead of quoting one, so no exclusion was needed and the
gate keeps its full coverage of that file. Preferred outcome — reworded rather than
excluded.

**F-2 — RESOLVED 2026-08-04 (owner: Agent 00, Program Director).**
`tests/scripts/scan-secrets.test.ts` contained a literal NUL byte at offset 3286, so
the scanner classified it as binary and did not policy-scan it. It was an authoring
artifact — the identical failure mode I hit in my own scanner. The byte is now composed
at runtime via `String.fromCharCode(0)`, so the file is source-clean and is policy-
scanned again. Confirmed by the scanner: `skipped 0`, and no `SKIPPED` line in the
output. This is why skipped files are reported out loud rather than dropped silently:
an unscanned file is an unenforced file.

**F-3 — RESOLVED 2026-08-04 (owner: Agent 02, Security and Governance Director).
This was a genuine security defect in the frozen contract.**
`PROHIBITED_PROVIDER_PATTERNS` was `\b`-anchored, and `\b` never fires between an
underscore and a letter because underscore is a word character. The helper therefore
returned `[]` for env-var names of the form `<VENDOR>_API_KEY=` for every major western
vendor — precisely the shape a leaked key takes in a `.env` file or a compose
environment block. The highest-value case the gate exists to catch was invisible to it.

Fix applied: every `\b` replaced with `(?<![a-z0-9])` … `(?![a-z0-9])`, so `_`, `-`,
`.` and `/` all count as boundaries. Recorded in
`coordination/decisions/0006-prohibited-pattern-boundaries.md`.

Team D's follow-up, in three parts:

1. **The canary fired as designed.** The pinned test asserting the old broken behaviour
   failed the moment the patterns were fixed, which is exactly what it was for. It has
   been rewritten to assert the *fixed* behaviour and renamed
   *"REGRESSION (underscore boundary): findProhibitedMatches catches `<VENDOR>_API_KEY=`
   shapes"*. It stays permanently, named and explicit, and now also checks that `-`,
   `.`, `/` and space each act as boundaries.
2. **Added a false-positive guard.** Widening boundaries can over-match, so a new test
   *"REGRESSION (no false positives)"* asserts that all six approved provider key names,
   every approved model id in the registry, and longer words containing a vendor
   substring are **not** flagged. A gate that cries wolf gets switched off.
3. **Removed the scanner's compensating second pass — measured, not assumed.** The
   scanner had been scanning each line twice, once raw and once with delimiters
   flattened to spaces, to work around F-3. With F-3 fixed at the source, I measured
   whether that pass still earned its keep, across 139,776 adversarial synthetic
   strings (vendor and approved tokens crossed with prefixes, suffixes, delimiters and
   wrappers) plus all 37,526 lines of this repository:

   | | matches found |
   |---|---|
   | flattened pass found, raw pass missed | **0** |
   | raw pass found, flattened pass missed | **48,143** |

   Zero gain is structural, not luck: flattening only ever swaps one non-`[a-z0-9]`
   character for another, and the new boundary lookarounds cannot distinguish them, so
   flattening can never enable a boundary the delimiter did not already enable.
   Meanwhile it destroys every pattern with an internal literal delimiter — the
   hyphenated vendor-plus-version model families, the hyphenated reasoning-model
   suffixes, the optional-underscore vendor forms, and all three banned hostnames —
   **11 of the 17 patterns**, counted programmatically after stripping character
   classes, since `[a-z0-9]` and `[1-4]` contain structural hyphens that make a naive
   count wrong (my first count said 9; that was the naive count). Tokens are not
   quoted here, because quoting them in a
   scanned file is itself a violation — this paragraph tripped the gate on first
   write). The pass was
   therefore **strictly dominated** and has been deleted. The reasoning and the
   measurement are recorded in the `HISTORY` comment on `scanText` so nobody
   re-adds it, and the end-to-end credential test still guards the behaviour through
   `scanDirectory`. Net: one fewer code path, identical coverage.

**F-4 — RESOLVED earlier in session (owner: contracts).**
`packages/contracts/contracts.test.ts` carried banned literals while absent from
`SCAN_EXCLUDE_GLOBS`, failing the gate. Fixed by its owner mid-session.

---

## 6. Bugs found and fixed in Team D's own work

1. **Sentinel-placeholder corruption in the scanner's glob converter.** Chained
   `String.replace` calls using placeholder tokens left literal NUL bytes in the source
   file, which made the scanner classify **itself** as binary and skip itself — a gate
   that silently excused its own source. Rewritten as a single-pass character walk; no
   sentinels. This is also how F-2 was recognised.
2. **The scanner's own explanatory comment tripped its own gate.** The comment
   documenting F-3 named the vendors literally. Reworded to describe the shape
   (`<VENDOR>_API_KEY=`) without the tokens. The gate correctly refused to make an
   exception for the file that implements it.
3. **Float trap in the multilingual rubric threshold.** A threshold of `0.67` with 3
   required items silently rejected the intended 2-of-3 pass, because `2/3` is
   `0.6666…`. Lowered to `0.6` with a comment, and pinned by a regression test that
   asserts the `0.67` variant still rejects.

---

## 7. NOT VERIFIED — read this before trusting anything above

- **No authenticated provider call was made. Not one.** There are no provider API keys
  in this environment; all six key env vars are unset. Nothing in this package has
  ever spoken to a model.
- **No real latency was measured for any provider.** Every millisecond figure in the
  test output is `node:test` measuring in-process fake clients. The `latency_ms: 12`
  values in eval tests are a hard-coded constant in a fake, not a network measurement.
- **No live fallback was exercised.** The fallback chains, circuit breaker, cooldown
  and retry settings are verified as *correct configuration* — the structure is
  asserted by test — but no provider outage was simulated end to end and no request
  has ever failed over.
- **No LiteLLM proxy was started.** `litellm.config.yaml` has never been loaded by
  LiteLLM. It is not validated against a running proxy, only against the LiteLLM
  documentation for the config keys used. Every key emitted was read from LiteLLM's
  own docs during this build; keys I could not verify (including a routing strategy
  value and `drop_params`) were deliberately omitted rather than guessed.
- **No model quality or benchmark claim is made.** The eval harness is exercised only
  by fake in-process clients. "Coding-specialised", "flagship", "stronger" in the
  registry notes reflect vendor naming and vendor claims, not measurements taken here.
- **10 of 25 registry rows have no verified price** and are marked `unverified` with
  `null` rates. This is a deliberate, correct outcome, not an omission.
- **`supports_tools` is unverified on 22 of 25 rows.** `false` means "not proven",
  not "unsupported".
- **`mk-vision` and `mk-voice` cannot run under the budget guard today**, because
  their models have no published per-token price. Unblocking requires a verified rate,
  not a relaxed guard.
- **DashScope's regional base URL is workspace-templated** and unresolved. No
  `api_base` is emitted for hosted providers; the LiteLLM provider integration owns
  the endpoint. This must be confirmed per account before production traffic.
- **Baidu Qianfan endpoint is ambiguous** (two conflicting official hosts/paths) and
  is not routed at all.
- **The Ollama default `127.0.0.1:11434`** was not re-read from Ollama's docs in this
  build; `OLLAMA_BASE_URL` overrides it. Ollama is not installed or running here.
- **The P0 gate proves absence of *known* prohibited patterns, nothing more.** It is
  green repo-wide, but it can only catch the vendors and hostnames enumerated in the
  frozen pattern list. A western provider reached through an unlisted hostname, a
  proxy, or a base URL supplied at runtime from an env var would pass the gate. Static
  scanning is a necessary control, not a sufficient one.
- **`MiniMax-M3` long-input jobs will under-estimate cost** because only the ≤512k
  input tier price is recorded.

---

## 8. Blockers

Missing environment variables, by NAME:

| Name | Blocks |
|---|---|
| `DEEPSEEK_API_KEY` | `mk-routine` primary; `mk-fast`/`mk-code-fallback`/`mk-reasoning` fallbacks |
| `DASHSCOPE_API_KEY` | `mk-research` and `mk-vision` primaries |
| `ZAI_API_KEY` | `mk-fast`, `mk-code-fallback`, `mk-reasoning` primaries |
| `MOONSHOT_API_KEY` | `mk-code` primary |
| `MINIMAX_API_KEY` | `mk-voice` primary; `mk-research` fallback |
| `MINIMAX_GROUP_ID` | possibly required by some MiniMax endpoints; requirement not stated on the pages read |
| `QIANFAN_API_KEY` | Qianfan cold standby only |
| `OLLAMA_BASE_URL` | `mk-local` (also needs Ollama installed with the `qwen3` tags pulled) |
| `LITELLM_MASTER_KEY` | starting the gateway at all |
| `LITELLM_SALT_KEY` | LiteLLM key encryption |
| `LITELLM_VKEY_TELEGRAM` / `_HERMES` / `_OPENCODE` / `_N8N` | per-worker scoped keys; must be minted via `/key/generate` after the proxy is up |

Non-credential blockers:

- **No LiteLLM proxy deployed**, so nothing can be verified end to end.
- **No pricing published** for the Qwen VL models — blocks `mk-vision` budgeting.
- **No per-character price published** for MiniMax speech — blocks `mk-voice` budgeting.
- **DashScope workspace id / region unresolved.**
- **F-1 must be resolved by Agent 00** before the P0 gate can pass repo-wide.

---

## 9. Handoff

**For every team calling a model:** import from `packages/gateway/alias-routes.ts` and
call one of the nine aliases. Never a raw model id, never a provider SDK directly.
Before spending, call `preflight(alias, tokens, budgetState, kind)` from
`cost-estimator.ts` and honour the verdict — `block` means block. An `unpriceable`
estimate is always a block; do not work around it.

**For the reliability team:** `judgeBudget` is pure and synchronous. `BudgetState` is
yours to supply and persist; the gateway does not track spend.

**For whoever wires the real eval client:** implement `EvalClient` from
`eval-harness.ts` (one `complete()` method) pointing at the LiteLLM proxy, then call
`runSuiteOrBlock(makeClient)`. It refuses to run without credentials. Report real
latency from the client or `null` — never a placeholder.

**For CI:** add `node scripts/scan-prohibited-providers.ts` as a blocking gate. It is
also importable (`scanDirectory`, `exitCodeFor`, `formatScanReport`) for use inside a
composite gate runner.

Policy contract: `coordination/interface-contracts/model-policy.md`.
