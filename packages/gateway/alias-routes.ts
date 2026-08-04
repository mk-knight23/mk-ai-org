/**
 * Alias -> model chain table. Applications call the nine aliases in
 * contracts/models.ts and never a raw model id, so a model swap is a change here
 * and nowhere else.
 *
 * Ordering rule used throughout: prefer the cheapest route whose price is
 * doc-verified, because an unpriceable primary means the budget guard has to
 * block the call rather than guess. Where an alias has no priceable option at
 * all (vision, voice) that is called out in the purpose string instead of hidden.
 */

import type { AliasRoute, AllowedProvider, ModelAlias } from '../contracts/models.ts';
import { MODEL_ALIASES } from '../contracts/models.ts';
import { findModel, isPriceable } from './provider-registry.ts';

export interface AliasModelChain {
  readonly alias: ModelAlias;
  /** model_ids in priority order. models[0] is primary; the rest are fallbacks. */
  readonly models: readonly string[];
  readonly purpose: string;
  /** true only when an operator has explicitly enabled the provider's premium tier. */
  readonly premium: boolean;
}

/**
 * Expensive tiers deliberately kept OUT of every default chain. Reaching these
 * requires an explicit operator decision (MK_PREMIUM_MODELS_ENABLED) and a
 * premium-flagged route. Enforced by test.
 */
export const PREMIUM_RESERVE_MODEL_IDS: readonly string[] = Object.freeze([
  'kimi-k3',
  'kimi-k2.7-code-highspeed',
]);

export const ALIAS_MODEL_CHAINS: readonly AliasModelChain[] = Object.freeze([
  {
    alias: 'mk-fast',
    models: ['glm-4.7-flashx', 'glm-4.7-flash', 'deepseek-v4-flash'],
    purpose:
      'Cheapest acceptable answer for classification, routing and short replies. GLM FlashX first ($0.07/$0.40 per Mtok), the documented-free GLM Flash tier second, DeepSeek flash third so a Z.ai outage does not take the alias down.',
    premium: false,
  },
  {
    alias: 'mk-routine',
    models: ['deepseek-v4-flash', 'glm-4.7-flashx', 'qwen3.6-flash'],
    purpose:
      'Default worker model for ordinary task execution. DeepSeek flash primary at a doc-verified $0.14/$0.28 per Mtok. Third hop is Qwen flash, whose price is unpublished, so reaching it makes the cost estimator refuse and the budget guard block — that is intentional back-pressure, not a bug.',
    premium: false,
  },
  {
    alias: 'mk-research',
    models: ['qwen-long-latest', 'qwen3.7-max', 'MiniMax-M3'],
    purpose:
      'Long-document research and synthesis. qwen-long-latest leads because it is the only 10M-context route with a published price; qwen3.7-max is the stronger general Qwen tier but has no published price; MiniMax-M3 gives a cross-provider escape hatch.',
    premium: false,
  },
  {
    alias: 'mk-code',
    models: ['kimi-k2.7-code', 'kimi-k2.6', 'glm-5.2'],
    purpose:
      'Primary coding route. Kimi K2.7 Code at $0.95/$4.00 per Mtok, then Kimi K2.6 at the same input rate, then GLM 5.2 as a different-vendor backstop.',
    premium: false,
  },
  {
    alias: 'mk-code-fallback',
    models: ['glm-5.2', 'glm-4.7', 'deepseek-v4-pro'],
    purpose:
      'Second-opinion coding route, deliberately a different vendor from mk-code so a Moonshot incident cannot stall all code work. GLM 5.2 flagship first, GLM 4.7 cheaper, DeepSeek pro last.',
    premium: false,
  },
  {
    alias: 'mk-reasoning',
    models: ['glm-5.2', 'deepseek-v4-pro', 'glm-4.7'],
    purpose:
      'Hard reasoning and planning. GLM 5.2 flagship (1M context, $1.40/$4.40 per Mtok) with DeepSeek pro as the cross-vendor fallback. Kimi K3 is deliberately excluded: at $15/Mtok output it is a premium reserve, not a default.',
    premium: false,
  },
  {
    alias: 'mk-vision',
    models: ['qwen3-vl-plus', 'qwen3-vl-flash'],
    purpose:
      'Image and document understanding. WARNING: neither Qwen VL id has a published price, so every mk-vision call is currently unpriceable and the budget guard will block it until a rate is verified. Both fallback hops are DashScope because no second vendor vision id could be confirmed from official docs.',
    premium: false,
  },
  {
    alias: 'mk-voice',
    models: ['speech-2.8-hd', 'speech-2.8-turbo'],
    purpose:
      'Text to speech. MiniMax speech is billed per character, not per token, so it is unpriceable by this token-based estimator by design. Both hops are MiniMax because no other allowed provider has a doc-confirmed TTS model id.',
    premium: false,
  },
  {
    alias: 'mk-local',
    models: ['qwen3:8b', 'qwen3:14b'],
    purpose:
      'Local Qwen via Ollama for private or offline work. Both hops stay local on purpose: silently failing over to a hosted provider would leak data the caller chose to keep on the machine.',
    premium: false,
  },
]);

const CHAIN_BY_ALIAS: ReadonlyMap<ModelAlias, AliasModelChain> = new Map(
  ALIAS_MODEL_CHAINS.map((c) => [c.alias, c]),
);

function providerOf(modelId: string): AllowedProvider {
  const model = findModel(modelId);
  if (!model) throw new Error(`alias-routes: ${modelId} is not in the provider registry`);
  return model.provider;
}

function toRoute(chain: AliasModelChain): AliasRoute {
  const providers = chain.models.map(providerOf);
  const fallbacks = [...new Set(providers.slice(1))];
  return Object.freeze({
    alias: chain.alias,
    primary_provider: providers[0],
    fallback_providers: Object.freeze(fallbacks),
    purpose: chain.purpose,
    premium: chain.premium,
  });
}

/** The contract-shaped view of the table above. */
export const ALIAS_ROUTES: readonly AliasRoute[] = Object.freeze(ALIAS_MODEL_CHAINS.map(toRoute));

export function chainFor(alias: ModelAlias): readonly string[] {
  const chain = CHAIN_BY_ALIAS.get(alias);
  if (!chain) throw new Error(`alias-routes: no chain for alias ${alias}`);
  return chain.models;
}

export function primaryModelFor(alias: ModelAlias): string {
  return chainFor(alias)[0];
}

export function routeFor(alias: ModelAlias): AliasRoute {
  const route = ALIAS_ROUTES.find((r) => r.alias === alias);
  if (!route) throw new Error(`alias-routes: no route for alias ${alias}`);
  return route;
}

/** True when the alias's primary model has a doc-verified price. */
export function isAliasPriceable(alias: ModelAlias): boolean {
  const model = findModel(primaryModelFor(alias));
  return model !== undefined && isPriceable(model);
}

/**
 * Structural self-check. Throws rather than emitting a config that routes an
 * alias somewhere the policy does not allow.
 */
export function assertAliasIntegrity(): void {
  if (ALIAS_MODEL_CHAINS.length !== MODEL_ALIASES.length) {
    throw new Error(
      `alias-routes: expected ${MODEL_ALIASES.length} chains, found ${ALIAS_MODEL_CHAINS.length}`,
    );
  }
  for (const alias of MODEL_ALIASES) {
    const chain = CHAIN_BY_ALIAS.get(alias);
    if (!chain) throw new Error(`alias-routes: alias ${alias} has no chain`);
    if (chain.models.length < 2) {
      throw new Error(`alias-routes: ${alias} needs at least one fallback`);
    }
    if (new Set(chain.models).size !== chain.models.length) {
      throw new Error(`alias-routes: ${alias} repeats a model id in its chain`);
    }
    for (const modelId of chain.models) {
      providerOf(modelId); // throws when unknown or not registry-backed
      if (!chain.premium && PREMIUM_RESERVE_MODEL_IDS.includes(modelId)) {
        throw new Error(
          `alias-routes: ${alias} is not premium but routes to premium reserve ${modelId}`,
        );
      }
    }
  }
}
