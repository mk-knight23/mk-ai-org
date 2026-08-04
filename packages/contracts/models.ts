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
 * Patterns are lowercase substrings and regexes applied to lowercased input.
 */
export const PROHIBITED_PROVIDER_PATTERNS: readonly RegExp[] = Object.freeze([
  /\bopenai\b/,
  /\bchatgpt\b/,
  /\bgpt-[0-9]/,
  /\bo[1-4]-(mini|preview|pro)\b/,
  /\banthropic\b/,
  /\bclaude-/,
  /\bgemini\b/,
  /\bpalm-2\b/,
  /\bvertex[_-]?ai\b/,
  /api\.openai\.com/,
  /api\.anthropic\.com/,
  /generativelanguage\.googleapis\.com/,
  /\bazure[_-]?openai\b/,
  /\bbedrock\b/,
  /\bgrok-/,
  /\bmistral(-|\b)/,
  /\bllama-?[0-9]/,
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
