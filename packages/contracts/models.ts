/**
 * FROZEN CONTRACT — Gate 0. Chinese-model-only policy is enforced from this file.
 * Owner: Agent 02 Security and Governance Director.
 */

/** Providers permitted anywhere in the system. */
export const ALLOWED_PROVIDERS = [
  'deepseek',
  'dashscope', // Alibaba Qwen / Model Studio
  'zai', // Z.ai / GLM
  'moonshot', // Kimi
  'minimax',
  'qianfan', // Baidu ERNIE
  'ollama', // local Chinese open-weight models only
] as const;
export type AllowedProvider = (typeof ALLOWED_PROVIDERS)[number];

/**
 * P0 policy. Any match in config, code, env, or logs is a Gate failure.
 * Patterns are regexes applied to lowercased input.
 *
 * Boundaries are written as `(?<![a-z0-9])` / `(?![a-z0-9])` rather than `\b`, because
 * underscore is a word character, so `\b` never fires between `_` and a letter. With `\b`
 * anchoring, a vendor name in an env-var form such as `<VENDOR>_API_KEY=` did NOT match —
 * precisely the shape a leaked key takes in a `.env` file or a compose environment block.
 * Team D found this against the frozen helper during the Phase 1 build; see
 * coordination/decisions/0006-prohibited-pattern-boundaries.md. Treating `_ - .` as
 * boundaries closes it while still refusing to match inside a longer word.
 */
export const PROHIBITED_PROVIDER_PATTERNS: readonly RegExp[] = Object.freeze([
  /(?<![a-z0-9])openai(?![a-z0-9])/,
  /(?<![a-z0-9])chatgpt(?![a-z0-9])/,
  /(?<![a-z0-9])gpt-[0-9]/,
  /(?<![a-z0-9])o[1-4]-(mini|preview|pro)(?![a-z0-9])/,
  /(?<![a-z0-9])anthropic(?![a-z0-9])/,
  /(?<![a-z0-9])claude-/,
  /(?<![a-z0-9])gemini(?![a-z0-9])/,
  /(?<![a-z0-9])palm-2(?![a-z0-9])/,
  /(?<![a-z0-9])vertex[_-]?ai(?![a-z0-9])/,
  /api\.openai\.com/,
  /api\.anthropic\.com/,
  /generativelanguage\.googleapis\.com/,
  /(?<![a-z0-9])azure[_-]?openai(?![a-z0-9])/,
  /(?<![a-z0-9])bedrock(?![a-z0-9])/,
  /(?<![a-z0-9])grok-/,
  /(?<![a-z0-9])mistral(?![a-z0-9])/,
  /(?<![a-z0-9])llama-?[0-9]/,
]);

/** Files/dirs excluded from the prohibited-provider scan, with justification. */
export const SCAN_EXCLUDE_GLOBS: readonly string[] = Object.freeze([
  'node_modules',
  '.git',
  'coordination/evidence',
  // The policy file itself and its test necessarily contain the banned strings.
  'packages/contracts/models.ts',
  'packages/gateway/prohibited-scan.test.ts',
  'packages/gateway/policy.test.ts',
  'tests/redteam',
  'coordination/interface-contracts/model-policy.md',
]);

/** Application-facing aliases. Applications MUST call aliases, never raw model ids. */
export const MODEL_ALIASES = [
  'mk-fast',
  'mk-routine',
  'mk-research',
  'mk-code',
  'mk-code-fallback',
  'mk-reasoning',
  'mk-vision',
  'mk-voice',
  'mk-local',
] as const;
export type ModelAlias = (typeof MODEL_ALIASES)[number];

export interface AliasRoute {
  readonly alias: ModelAlias;
  readonly primary_provider: AllowedProvider;
  /** Fallbacks must also be allowed providers. Enforced by test. */
  readonly fallback_providers: readonly AllowedProvider[];
  readonly purpose: string;
  /** true only when the provider's premium tier is explicitly enabled by an operator. */
  readonly premium: boolean;
}

export interface ProviderModel {
  readonly provider: AllowedProvider;
  /** Exact model id sent on the wire. */
  readonly model_id: string;
  readonly api_base: string;
  /** Env var NAME that holds the key. Never the value. */
  readonly key_env: string;
  readonly context_tokens: number | null;
  readonly usd_per_mtok_in: number | null;
  readonly usd_per_mtok_out: number | null;
  readonly supports_tools: boolean;
  /**
   * How the above numbers were established.
   * 'doc' = read from official documentation during this build
   * 'api' = read from an authenticated model-list/pricing endpoint
   * 'unverified' = not yet confirmed; MUST NOT be relied on for production budgeting
   */
  readonly verification: 'doc' | 'api' | 'unverified';
  readonly verified_source: string | null;
  readonly verified_at: string | null;
}

export function isAllowedProvider(x: string): x is AllowedProvider {
  return (ALLOWED_PROVIDERS as readonly string[]).includes(x);
}

/** Returns every prohibited pattern that matches the given text. */
export function findProhibitedMatches(text: string): string[] {
  const lower = text.toLowerCase();
  const hits: string[] = [];
  for (const re of PROHIBITED_PROVIDER_PATTERNS) {
    const m = lower.match(re);
    if (m) hits.push(m[0]);
  }
  return hits;
}
