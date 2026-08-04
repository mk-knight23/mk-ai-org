/**
 * Provider model facts, read from official provider documentation on 2026-08-04.
 *
 * ANTI-FABRICATION RULE FOR THIS FILE
 * -----------------------------------
 * No number in this file may be guessed. `verification: 'doc'` means the price and
 * context window on that row were read off the page named in `verified_source`.
 * `verification: 'unverified'` means the model id itself came from an official page
 * but the pricing was NOT published anywhere readable, so `usd_per_mtok_*` are null
 * and the cost estimator MUST refuse to price the model.
 *
 * No authenticated provider call was made while building this file. There are no
 * provider API keys in this environment. `key_env` is an env var NAME, never a value.
 */

import type { ProviderModel } from '../contracts/models.ts';

export const VERIFIED_AT = '2026-08-04';

/** Official documentation URLs actually fetched and read during this build. */
export const SOURCES = Object.freeze({
  DS_PRICING: 'https://api-docs.deepseek.com/quick_start/pricing',
  DS_TOOLS: 'https://api-docs.deepseek.com/guides/tool_calls',
  ZAI_PRICING: 'https://docs.z.ai/guides/overview/pricing',
  ZAI_47: 'https://docs.z.ai/guides/llm/glm-4.7',
  ZAI_52: 'https://docs.z.ai/guides/llm/glm-5.2',
  DASH_MODELS: 'https://www.alibabacloud.com/help/en/model-studio/models',
  DASH_LONG: 'https://www.alibabacloud.com/help/en/model-studio/qwen-long',
  DASH_CODER: 'https://www.alibabacloud.com/help/en/model-studio/qwen-coder',
  DASH_VISION: 'https://www.alibabacloud.com/help/en/model-studio/vision',
  KIMI_API: 'https://platform.kimi.ai/docs/api/chat',
  KIMI_K3: 'https://platform.kimi.ai/docs/pricing/chat-k3.md',
  KIMI_K26: 'https://platform.kimi.ai/docs/pricing/chat-k26.md',
  KIMI_K27C: 'https://platform.kimi.ai/docs/pricing/chat-k27-code.md',
  KIMI_TOOLS: 'https://platform.kimi.ai/docs/guide/use-kimi-api-to-complete-tool-calls.md',
  MM_PAYGO: 'https://platform.minimax.io/docs/guides/pricing-paygo.md',
  MM_T2A: 'https://platform.minimax.io/docs/api-reference/speech-t2a-async-create',
  QIANFAN_INTL: 'https://intl.cloud.baidu.com/en/doc/qianfan/s/qm8qxemze-intl-en',
  OLLAMA_QWEN3: 'https://ollama.com/library/qwen3',
});

/** Base endpoints, each read off the page in SOURCES. */
const BASE = Object.freeze({
  deepseek: 'https://api.deepseek.com',
  zai: 'https://api.z.ai/api/paas/v4',
  moonshot: 'https://api.moonshot.ai/v1',
  minimax: 'https://api.minimax.io/v1',
  // Region-templated. `{WorkspaceId}` must be substituted per deployment.
  dashscope: 'https://{WorkspaceId}.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1',
  qianfan: 'https://api.baiduqianfan.ai/v1',
  ollama: 'http://127.0.0.1:11434',
});

/** A registry row plus the plain-language caveat that belongs with it. */
export interface RegistryEntry extends ProviderModel {
  /** Free text. Says what is NOT known as loudly as what is. */
  readonly note: string;
}

export const REGISTRY_ENTRIES: readonly RegistryEntry[] = Object.freeze([
  // ---------------- DeepSeek ----------------
  {
    provider: 'deepseek', model_id: 'deepseek-v4-flash', api_base: BASE.deepseek,
    key_env: 'DEEPSEEK_API_KEY', context_tokens: 1_000_000,
    usd_per_mtok_in: 0.14, usd_per_mtok_out: 0.28, supports_tools: false,
    verification: 'doc', verified_source: SOURCES.DS_PRICING, verified_at: VERIFIED_AT,
    note: 'Price row is the CACHE MISS input price; the page also lists a $0.0028/Mtok cache-hit input rate, so real spend can be lower. Context printed as "1M" (max output 384K). Tool calling NOT verified for this id: the tool-calls page only demonstrates deepseek-v4-pro.',
  },
  {
    provider: 'deepseek', model_id: 'deepseek-v4-pro', api_base: BASE.deepseek,
    key_env: 'DEEPSEEK_API_KEY', context_tokens: 1_000_000,
    usd_per_mtok_in: 0.435, usd_per_mtok_out: 0.87, supports_tools: true,
    verification: 'doc', verified_source: SOURCES.DS_PRICING, verified_at: VERIFIED_AT,
    note: 'Cache-miss input price; cache-hit input listed at $0.003625/Mtok. Tool calling verified at ' + SOURCES.DS_TOOLS + '. The pricing page warns a peak/off-peak policy (2x at peak) is planned with no effective date announced, so these numbers can move.',
  },

  // ---------------- DashScope / Qwen ----------------
  {
    provider: 'dashscope', model_id: 'qwen3.7-max', api_base: BASE.dashscope,
    key_env: 'DASHSCOPE_API_KEY', context_tokens: null,
    usd_per_mtok_in: null, usd_per_mtok_out: null, supports_tools: false,
    verification: 'unverified', verified_source: SOURCES.DASH_MODELS, verified_at: VERIFIED_AT,
    note: 'Model id is doc-confirmed. Pricing and context window are NOT published on any Model Studio page I could read (the models-and-pricing URL 404s), so both are null and this model cannot be cost-estimated. The base URL template was confirmed on the Model Studio wire-compatibility page, whose URL contains a policy-prohibited vendor token and is therefore recorded only in coordination/interface-contracts/model-policy.md.',
  },
  {
    provider: 'dashscope', model_id: 'qwen3.7-plus', api_base: BASE.dashscope,
    key_env: 'DASHSCOPE_API_KEY', context_tokens: null,
    usd_per_mtok_in: null, usd_per_mtok_out: null, supports_tools: false,
    verification: 'unverified', verified_source: SOURCES.DASH_MODELS, verified_at: VERIFIED_AT,
    note: 'Model id doc-confirmed on the model list and used in the vision guide examples, so it accepts image input. Pricing and context window not published; null on purpose.',
  },
  {
    provider: 'dashscope', model_id: 'qwen3.6-flash', api_base: BASE.dashscope,
    key_env: 'DASHSCOPE_API_KEY', context_tokens: null,
    usd_per_mtok_in: null, usd_per_mtok_out: null, supports_tools: false,
    verification: 'unverified', verified_source: SOURCES.DASH_MODELS, verified_at: VERIFIED_AT,
    note: 'Model id doc-confirmed. Assumed cheapest Qwen tier by naming convention only — that assumption is NOT evidence and no price is recorded.',
  },
  {
    provider: 'dashscope', model_id: 'qwen-long-latest', api_base: BASE.dashscope,
    key_env: 'DASHSCOPE_API_KEY', context_tokens: 10_000_000,
    usd_per_mtok_in: 0.072, usd_per_mtok_out: 0.287, supports_tools: false,
    verification: 'doc', verified_source: SOURCES.DASH_LONG, verified_at: VERIFIED_AT,
    note: 'Prices quoted by the page for the China (Beijing) region; the Singapore region may differ and was not separately published. Page also lists a pinned id qwen-long-2025-01-25 and half-price batch rates.',
  },
  {
    provider: 'dashscope', model_id: 'qwen3-coder-next', api_base: BASE.dashscope,
    key_env: 'DASHSCOPE_API_KEY', context_tokens: null,
    usd_per_mtok_in: null, usd_per_mtok_out: null, supports_tools: false,
    verification: 'unverified', verified_source: SOURCES.DASH_CODER, verified_at: VERIFIED_AT,
    note: 'Model id doc-confirmed on the Qwen coder page, which states only that "unit price varies depending on the model" and links to a model list that does not carry price columns. No price recorded.',
  },
  {
    provider: 'dashscope', model_id: 'qwen3-vl-plus', api_base: BASE.dashscope,
    key_env: 'DASHSCOPE_API_KEY', context_tokens: null,
    usd_per_mtok_in: null, usd_per_mtok_out: null, supports_tools: false,
    verification: 'unverified', verified_source: SOURCES.DASH_VISION, verified_at: VERIFIED_AT,
    note: 'Vision/VL model id doc-confirmed. No pricing or context window published on the vision guide.',
  },
  {
    provider: 'dashscope', model_id: 'qwen3-vl-flash', api_base: BASE.dashscope,
    key_env: 'DASHSCOPE_API_KEY', context_tokens: null,
    usd_per_mtok_in: null, usd_per_mtok_out: null, supports_tools: false,
    verification: 'unverified', verified_source: SOURCES.DASH_VISION, verified_at: VERIFIED_AT,
    note: 'Cheaper VL tier, id doc-confirmed. Used as the OCR-ish route because NO dedicated Qwen OCR model id could be confirmed — the qwen-ocr documentation URL returns 404. Do not claim OCR-specialised behaviour without testing.',
  },

  // ---------------- Z.ai / GLM ----------------
  {
    provider: 'zai', model_id: 'glm-4.7-flash', api_base: BASE.zai,
    key_env: 'ZAI_API_KEY', context_tokens: 200_000,
    usd_per_mtok_in: 0, usd_per_mtok_out: 0, supports_tools: false,
    verification: 'doc', verified_source: SOURCES.ZAI_PRICING, verified_at: VERIFIED_AT,
    note: 'The pricing page lists this tier as "Free", which is why both rates are 0. Free tiers carry rate limits and availability caveats that were NOT verified, so treat this as best-effort capacity, not a guaranteed zero-cost route. Context window from ' + SOURCES.ZAI_47 + '.',
  },
  {
    provider: 'zai', model_id: 'glm-4.7-flashx', api_base: BASE.zai,
    key_env: 'ZAI_API_KEY', context_tokens: 200_000,
    usd_per_mtok_in: 0.07, usd_per_mtok_out: 0.4, supports_tools: false,
    verification: 'doc', verified_source: SOURCES.ZAI_PRICING, verified_at: VERIFIED_AT,
    note: 'Cheapest paid GLM tier found. Context window (200K, max output 128K) from ' + SOURCES.ZAI_47 + '. Tool calling not verified: the GLM function-call guide URL 404s.',
  },
  {
    provider: 'zai', model_id: 'glm-4.7', api_base: BASE.zai,
    key_env: 'ZAI_API_KEY', context_tokens: 200_000,
    usd_per_mtok_in: 0.6, usd_per_mtok_out: 2.2, supports_tools: false,
    verification: 'doc', verified_source: SOURCES.ZAI_PRICING, verified_at: VERIFIED_AT,
    note: 'General-purpose GLM tier. Context window from ' + SOURCES.ZAI_47 + '. Tool calling not verified.',
  },
  {
    provider: 'zai', model_id: 'glm-5.2', api_base: BASE.zai,
    key_env: 'ZAI_API_KEY', context_tokens: 1_000_000,
    usd_per_mtok_in: 1.4, usd_per_mtok_out: 4.4, supports_tools: false,
    verification: 'doc', verified_source: SOURCES.ZAI_PRICING, verified_at: VERIFIED_AT,
    note: 'Flagship GLM tier; context window 1M from ' + SOURCES.ZAI_52 + '. Most expensive allowed non-Kimi route, so budget guards matter here. Tool calling not verified.',
  },

  // ---------------- Moonshot / Kimi ----------------
  {
    provider: 'moonshot', model_id: 'kimi-k2.6', api_base: BASE.moonshot,
    key_env: 'MOONSHOT_API_KEY', context_tokens: 262_144,
    usd_per_mtok_in: 0.95, usd_per_mtok_out: 4, supports_tools: true,
    verification: 'doc', verified_source: SOURCES.KIMI_K26, verified_at: VERIFIED_AT,
    note: 'Cache-miss input price; cache-hit input listed at $0.16/Mtok. Tool calling verified at ' + SOURCES.KIMI_TOOLS + ', which names this id explicitly.',
  },
  {
    provider: 'moonshot', model_id: 'kimi-k2.7-code', api_base: BASE.moonshot,
    key_env: 'MOONSHOT_API_KEY', context_tokens: 262_144,
    usd_per_mtok_in: 0.95, usd_per_mtok_out: 4, supports_tools: false,
    verification: 'doc', verified_source: SOURCES.KIMI_K27C, verified_at: VERIFIED_AT,
    note: 'Cache-miss input price; cache-hit input $0.19/Mtok. Coding-specialised per the model name only — no benchmark was run here. Tool calling NOT verified for this id (the tool-calls guide names kimi-k3/k2.6/k2.5, not this one).',
  },
  {
    provider: 'moonshot', model_id: 'kimi-k2.7-code-highspeed', api_base: BASE.moonshot,
    key_env: 'MOONSHOT_API_KEY', context_tokens: 262_144,
    usd_per_mtok_in: 1.9, usd_per_mtok_out: 8, supports_tools: false,
    verification: 'doc', verified_source: SOURCES.KIMI_K27C, verified_at: VERIFIED_AT,
    note: 'Exactly 2x the standard k2.7-code rates for latency, per the same table. Cache-hit input $0.38/Mtok. No latency figure was measured here, so the speed benefit is a vendor claim only. Treat as premium.',
  },
  {
    provider: 'moonshot', model_id: 'kimi-k3', api_base: BASE.moonshot,
    key_env: 'MOONSHOT_API_KEY', context_tokens: 1_048_576,
    usd_per_mtok_in: 3, usd_per_mtok_out: 15, supports_tools: true,
    verification: 'doc', verified_source: SOURCES.KIMI_K3, verified_at: VERIFIED_AT,
    note: 'Most expensive route in this registry: $15/Mtok output is 300x glm-4.7-flashx output. Cache-hit input $0.30/Mtok. Tool calling verified at ' + SOURCES.KIMI_TOOLS + '. Base URL and key env name from ' + SOURCES.KIMI_API + '. Must stay premium-gated.',
  },

  // ---------------- MiniMax ----------------
  {
    provider: 'minimax', model_id: 'MiniMax-M3', api_base: BASE.minimax,
    key_env: 'MINIMAX_API_KEY', context_tokens: null,
    usd_per_mtok_in: 0.3, usd_per_mtok_out: 1.2, supports_tools: false,
    verification: 'doc', verified_source: SOURCES.MM_PAYGO, verified_at: VERIFIED_AT,
    note: 'TIERED PRICING. These are the rates for requests with <=512k input tokens; the same page doubles them to $0.60/$2.40 above 512k input, and a Priority lane costs $0.45/$1.80. The estimator here uses the cheap tier, so long-input jobs will UNDER-estimate. Context window not published on any page read.',
  },
  {
    provider: 'minimax', model_id: 'MiniMax-M2.7', api_base: BASE.minimax,
    key_env: 'MINIMAX_API_KEY', context_tokens: null,
    usd_per_mtok_in: 0.3, usd_per_mtok_out: 1.2, supports_tools: false,
    verification: 'doc', verified_source: SOURCES.MM_PAYGO, verified_at: VERIFIED_AT,
    note: 'Flat rates on the pay-as-you-go page, no input-size tiering listed. Context window not published. MINIMAX_GROUP_ID may also be required by some MiniMax endpoints; that requirement was not stated on the pages read.',
  },
  {
    provider: 'minimax', model_id: 'speech-2.8-hd', api_base: BASE.minimax,
    key_env: 'MINIMAX_API_KEY', context_tokens: null,
    usd_per_mtok_in: null, usd_per_mtok_out: null, supports_tools: false,
    verification: 'unverified', verified_source: SOURCES.MM_T2A, verified_at: VERIFIED_AT,
    note: 'Model id doc-confirmed on the async text-to-audio reference. Speech is billed PER CHARACTER, not per token, so a per-Mtok field cannot represent it honestly and both rates stay null. The official speech pricing page showed subscription tiers only, no per-character rate. Any figure you have seen for this elsewhere came from a third-party blog, not the vendor.',
  },
  {
    provider: 'minimax', model_id: 'speech-2.8-turbo', api_base: BASE.minimax,
    key_env: 'MINIMAX_API_KEY', context_tokens: null,
    usd_per_mtok_in: null, usd_per_mtok_out: null, supports_tools: false,
    verification: 'unverified', verified_source: SOURCES.MM_T2A, verified_at: VERIFIED_AT,
    note: 'Cheaper/faster speech tier, id doc-confirmed. Per-character billing, no vendor rate published. Not cost-estimable.',
  },

  // ---------------- Baidu Qianfan / ERNIE ----------------
  {
    provider: 'qianfan', model_id: 'ernie-4.0-turbo-8k', api_base: BASE.qianfan,
    key_env: 'QIANFAN_API_KEY', context_tokens: null,
    usd_per_mtok_in: null, usd_per_mtok_out: null, supports_tools: false,
    verification: 'unverified', verified_source: SOURCES.QIANFAN_INTL, verified_at: VERIFIED_AT,
    note: 'AMBIGUOUS ENDPOINT. The international English quick-start gives base https://api.baiduqianfan.ai/v1 while the China-region API reference documents a different host and /v2 path for the same operation. I could not resolve which applies to a given account, so this row is a documented cold standby only. No pricing published on either page. Not routed in the generated gateway config.',
  },
  {
    provider: 'qianfan', model_id: 'ernie-3.5-8k', api_base: BASE.qianfan,
    key_env: 'QIANFAN_API_KEY', context_tokens: null,
    usd_per_mtok_in: null, usd_per_mtok_out: null, supports_tools: false,
    verification: 'unverified', verified_source: SOURCES.QIANFAN_INTL, verified_at: VERIFIED_AT,
    note: 'Same endpoint ambiguity as ernie-4.0-turbo-8k. Model id appears only inside a quick-start code sample, not in a maintained model table. Cold standby.',
  },

  // ---------------- Ollama (local Chinese open-weight only) ----------------
  {
    provider: 'ollama', model_id: 'qwen3:8b', api_base: BASE.ollama,
    key_env: 'OLLAMA_BASE_URL', context_tokens: null,
    usd_per_mtok_in: 0, usd_per_mtok_out: 0, supports_tools: false,
    verification: 'doc', verified_source: SOURCES.OLLAMA_QWEN3, verified_at: VERIFIED_AT,
    note: 'Local inference: zero provider spend, which is why the rates are a truthful 0. Hardware, power and wall-clock cost are real and NOT modelled here. key_env is the base-URL variable, not a secret — local Ollama needs no API key. The 127.0.0.1:11434 default was not re-read from Ollama docs in this build; OLLAMA_BASE_URL overrides it.',
  },
  {
    provider: 'ollama', model_id: 'qwen3:14b', api_base: BASE.ollama,
    key_env: 'OLLAMA_BASE_URL', context_tokens: null,
    usd_per_mtok_in: 0, usd_per_mtok_out: 0, supports_tools: false,
    verification: 'doc', verified_source: SOURCES.OLLAMA_QWEN3, verified_at: VERIFIED_AT,
    note: 'Larger local tag from the same official tag list. Zero provider spend; needs more VRAM than the 8b tag. Context window not published on the library page.',
  },
]);
