# Interface Contract — Chinese-Model-Only Policy

Owner: Team D (Chinese Model Gateway). Consumers: every package and worker that calls a model.
Status: Phase 1. Last updated 2026-08-04.

> This file is listed in `SCAN_EXCLUDE_GLOBS` because it must name the prohibited
> vendors in order to describe the policy. It is the only Team D document allowed to.

---

## 1. The P0 rule

**Every model call in this system goes to a Chinese provider. There are no exceptions,
no temporary escape hatches, and no "just for testing" overrides.**

A single reference to a non-approved provider anywhere in the repository — code,
config, YAML, JSON, Markdown, SQL, shell, env templates, logs — is a **Gate failure**.
The build stops. It is not a warning.

### Allowed providers

Defined once, in `packages/contracts/models.ts` as `ALLOWED_PROVIDERS`:

| Provider key | Vendor | Role in this system |
|---|---|---|
| `deepseek` | DeepSeek | Default routine worker; cheap flash tier |
| `dashscope` | Alibaba Qwen / Model Studio | Research, long context, vision/VL |
| `zai` | Z.ai / GLM | Fast tier, general tier, flagship reasoning |
| `moonshot` | Moonshot / Kimi | Primary coding routes |
| `minimax` | MiniMax | Language, long context, text-to-speech |
| `qianfan` | Baidu ERNIE | Documented cold standby only (see §6) |
| `ollama` | local runtime | Local Chinese open-weight models only |

`ollama` is allowed **only** for Chinese open-weight models. Running a western
open-weight model through Ollama violates this policy just as much as calling a
western hosted API. The model id is what matters, not the runtime.

### Prohibited

`PROHIBITED_PROVIDER_PATTERNS` in `packages/contracts/models.ts` is the authority.
It currently covers OpenAI / ChatGPT / GPT-n, Anthropic / Claude, Google Gemini /
PaLM / Vertex AI, Azure OpenAI, AWS Bedrock, xAI Grok, Mistral, and Llama-n, plus
the hostnames `api.openai.com`, `api.anthropic.com` and
`generativelanguage.googleapis.com`.

---

## 2. How the scanner runs

```bash
# whole repo, from the repo root
node scripts/scan-prohibited-providers.ts

# any subtree (used by tests against fixture directories)
node scripts/scan-prohibited-providers.ts path/to/dir
```

Exit codes: **0** clean · **1** at least one violation · **2** the scan itself failed.

Output is one line per finding in `file:line: match` form, then one `SKIPPED` line per
unscanned file, then a summary and a `PASS`/`FAIL` verdict.

It is also importable, so other gates and tests can use it without shelling out:

```ts
import { scanDirectory, exitCodeFor, formatScanReport }
  from './scripts/scan-prohibited-providers.ts';
```

### What it scans

Everything except a short list of known-binary extensions. It is an **allow-by-default
scanner**: a gate that silently ignores an unfamiliar file type is not a gate.
Lockfiles are deliberately scanned, because a banned vendor arriving as a transitive
dependency is exactly what this catches. Anything genuinely skipped (binary
extension, embedded NUL byte, over 5 MB, symlink) is **reported on a `SKIPPED` line**,
never dropped in silence.

### The boundary detail that matters

The frozen patterns use `(?<![a-z0-9])` … `(?![a-z0-9])` rather than `\b`. This is
load-bearing, and it is worth understanding before anyone "tidies" it back.

`\b` treats underscore as a word character, so `\b` never fires between `_` and a
letter. Under the original `\b` anchoring the gate **could not see the single
highest-value case it exists to catch** — a leaked western credential written the way
credentials are always written:

```
OPENAI_API_KEY=abc         # \b anchoring: NO MATCH.  current patterns: caught
ANTHROPIC_API_KEY=abc      # \b anchoring: NO MATCH.  current patterns: caught
GEMINI_API_KEY=abc         # \b anchoring: NO MATCH.  current patterns: caught
AZURE_OPENAI_ENDPOINT=x    # \b anchoring: NO MATCH.  current patterns: caught
```

Team D found this against the frozen helper during the Phase 1 build; Agent 02 fixed it
at the source on 2026-08-04. Recorded in
`coordination/decisions/0006-prohibited-pattern-boundaries.md`.

Two permanent regression tests in `packages/gateway/prohibited-scan.test.ts` hold the
line in both directions, and both should be considered load-bearing:

- *"REGRESSION (underscore boundary)"* — `<VENDOR>_API_KEY=` shapes are caught, and
  `_`, `-`, `.`, `/` and space each act as a boundary.
- *"REGRESSION (no false positives)"* — approved provider key names, every approved
  model id, and longer words merely containing a vendor substring (`openaid-tooling`)
  are **not** flagged. A gate that cries wolf gets switched off.

> **Historical note, so it is not re-added.** While F-3 was open, the scanner ran a
> second pass over each line with delimiters flattened to spaces, to compensate. Once
> the patterns were fixed, that pass was measured across 139,776 adversarial strings
> and all 37,526 repository lines: it found **0** matches the raw pass missed, while
> the raw pass found **48,143** the flattened pass missed. Flattening only ever swaps
> one non-`[a-z0-9]` character for another, which the boundary lookarounds cannot
> distinguish, so it can never enable a boundary the delimiter did not already enable —
> while destroying every pattern with an internal literal delimiter. It was strictly
> dominated and has been removed. See the `HISTORY` comment on `scanText`.

### Adding an exclusion

Only by adding a path to `SCAN_EXCLUDE_GLOBS` in `packages/contracts/models.ts`, with
a comment saying why. Never by weakening a pattern and never by narrowing the file
types scanned. Supported forms: exact path, directory prefix, bare directory name
(matches at any depth), and `*` / `**` wildcards.

---

## 3. Where keys live

**Only env var NAMES appear in this repository. Never a value. Anywhere.**

| Provider | Env var NAME |
|---|---|
| DeepSeek | `DEEPSEEK_API_KEY` |
| Alibaba Qwen | `DASHSCOPE_API_KEY` |
| Z.ai / GLM | `ZAI_API_KEY` |
| Moonshot / Kimi | `MOONSHOT_API_KEY` |
| MiniMax | `MINIMAX_API_KEY` (some endpoints may also need `MINIMAX_GROUP_ID`) |
| Baidu Qianfan | `QIANFAN_API_KEY` |
| Ollama | `OLLAMA_BASE_URL` — a base URL, not a secret; local Ollama needs no key |
| Gateway | `LITELLM_MASTER_KEY`, `LITELLM_SALT_KEY` |
| Worker virtual keys | `LITELLM_VKEY_TELEGRAM`, `LITELLM_VKEY_HERMES`, `LITELLM_VKEY_OPENCODE`, `LITELLM_VKEY_N8N` |

Rules:

1. `ProviderModel.key_env` holds the **NAME**. A test asserts it matches
   `^[A-Z][A-Z0-9_]*$` and contains no `=`, `:` or `/`.
2. `litellm.config.yaml` references credentials **only** as `os.environ/<NAME>`. A
   test walks every emitted key/value pair and fails on anything resembling a literal
   token. The generator never reads a credential, so it cannot leak one.
3. **Workers never receive provider keys.** They get a scoped LiteLLM virtual key.
   Only the gateway process holds provider credentials.
4. No credential is ever printed, logged, or written into a status file — including
   in redacted or partial form.

---

## 4. How fallbacks are constrained

Applications call one of the nine aliases in `MODEL_ALIASES`
(`mk-fast`, `mk-routine`, `mk-research`, `mk-code`, `mk-code-fallback`,
`mk-reasoning`, `mk-vision`, `mk-voice`, `mk-local`) and **never a raw vendor model
id**. Swapping a model is a change in `packages/gateway/alias-routes.ts` and nowhere
else.

Enforced invariants (all covered by tests in `alias-routes.test.ts`):

- Every alias in the contract has exactly one chain; no alias is missing or duplicated.
- Every chain has **at least two entries**, so every alias has a working fallback.
- `primary_provider` and every entry in `fallback_providers` must satisfy
  `isAllowedProvider()`. A fallback to a non-approved provider is structurally
  impossible — `AliasRoute.fallback_providers` is typed `readonly AllowedProvider[]`,
  and it is derived from registry rows rather than hand-written.
- Every model id in every chain must resolve to a real `PROVIDER_MODELS` row.
- `premium` is `false` on every route. Expensive tiers (`kimi-k3`,
  `kimi-k2.7-code-highspeed`) are held in `PREMIUM_RESERVE_MODEL_IDS` and are
  asserted absent from every non-premium chain.
- `mk-code` and `mk-code-fallback` must resolve to **different vendors**, so one
  provider incident cannot stall all code work.
- `mk-local` may only ever route to `ollama`. Silently failing a local job over to a
  hosted provider would leak data the caller chose to keep on the machine.

In the generated gateway config, fallback deployments are named `<alias>-fbN`. These
are router-internal. Applications must not call them.

---

## 5. Cost policy interaction

`packages/gateway/cost-estimator.ts` **refuses to price a model whose rate is not
doc-verified**. It returns `status: 'unpriceable'` with `usd: null`, and the budget
guard converts that into a hard `block`. It never substitutes a sibling model's rate
or an average.

Consequence you should expect, not treat as a bug: **`mk-vision` and `mk-voice` are
blocked today**, because no official per-token price was published for the Qwen VL
models, and MiniMax speech bills per character rather than per token. Unblocking them
requires verifying a real rate, not relaxing the guard.

---

## 6. Why Baidu Qianfan is registered but not routed

Two reasons, both recorded in the registry notes:

1. **Endpoint ambiguity.** The international English quick-start documents
   `https://api.baiduqianfan.ai/v1`; the China-region API reference documents a
   different host and a `/v2` path for the same operation. Which applies to a given
   account could not be resolved from the documentation.
2. **No verified gateway prefix.** LiteLLM lists no native Baidu/Qianfan provider.
   The only alternative is the generic wire-compatible prefix, and that prefix string
   is itself a token this policy prohibits.

So Qianfan stays a documented cold standby: present in `PROVIDER_MODELS`, absent from
`litellm.config.yaml`, `LITELLM_PROVIDER_PREFIX.qianfan === null`, and asserted
unrouted by test.

---

## 7. Documentation-source note

One official page used during verification cannot be cited from any scanned file: the
Alibaba Model Studio wire-compatibility page, which confirmed the regional base-URL
template and the `DASHSCOPE_API_KEY` env var name. Its URL contains a prohibited
vendor token, so it is recorded only here:

`https://www.alibabacloud.com/help/en/model-studio/compatibility-of-openai-with-dashscope`

Every other source URL is stored inline in `packages/gateway/registry-data.ts`.
