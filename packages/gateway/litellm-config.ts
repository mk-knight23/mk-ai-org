/**
 * Generates packages/gateway/litellm.config.yaml from the provider registry and
 * the alias table. Run it with:
 *
 *   node packages/gateway/litellm-config.ts
 *
 * Guarantees this generator is responsible for:
 *  1. `model_name` is always an alias (or an alias-derived fallback deployment).
 *     Applications never see a raw vendor model id.
 *  2. Credentials appear only as `os.environ/<NAME>` references. No resolved
 *     secret value can reach the YAML, because the generator never reads one.
 *  3. Every routed provider is on ALLOWED_PROVIDERS and every LiteLLM provider
 *     prefix used here was read from LiteLLM's own provider documentation.
 */

import { writeFileSync } from 'node:fs';
import path from 'node:path';
import type { AllowedProvider, ModelAlias } from '../contracts/models.ts';
import { BUDGET } from '../contracts/budget.ts';
import { SERVICE_PORTS } from '../contracts/sql.ts';
import { ALIAS_MODEL_CHAINS, assertAliasIntegrity } from './alias-routes.ts';
import { assertRegistryIntegrity, findModel, isPriceable } from './provider-registry.ts';
import type { YamlMap, YamlValue } from './yaml-emit.ts';
import { emitYaml } from './yaml-emit.ts';

/**
 * Prefix LiteLLM expects in `litellm_params.model`, read from
 * https://docs.litellm.ai/docs/providers (plus the per-provider pages for
 * deepseek, zai and dashscope) on 2026-08-04.
 *
 * qianfan is null on purpose: LiteLLM lists no native Baidu/Qianfan provider,
 * and the generic wire-compatible prefix that would otherwise be used is itself
 * a string the P0 prohibited-provider scanner rejects. Qianfan therefore stays a
 * registry-documented cold standby and is not routed here.
 */
export const LITELLM_PROVIDER_PREFIX: Readonly<Record<AllowedProvider, string | null>> =
  Object.freeze({
    deepseek: 'deepseek',
    dashscope: 'dashscope',
    zai: 'zai',
    moonshot: 'moonshot',
    minimax: 'minimax',
    ollama: 'ollama',
    qianfan: null,
  });

/** Per-alias request timeout in seconds. Capped by BUDGET.MAX_EXECUTION_SECONDS. */
const ALIAS_TIMEOUT_SECONDS: Readonly<Record<ModelAlias, number>> = Object.freeze({
  'mk-fast': 30,
  'mk-routine': 90,
  'mk-research': 300,
  'mk-code': 180,
  'mk-code-fallback': 180,
  'mk-reasoning': 300,
  'mk-vision': 120,
  'mk-voice': 120,
  'mk-local': 600,
});

const NUM_RETRIES = 2;
const ALLOWED_FAILS = 3;
const COOLDOWN_SECONDS = 60;

/**
 * Worker virtual keys. Each worker gets a scoped LiteLLM key and never sees a
 * provider key. Env var NAMES only — the values live outside the repo.
 */
const WORKER_VIRTUAL_KEYS: ReadonlyArray<{
  readonly env_var_name: string;
  readonly aliases: readonly ModelAlias[];
}> = Object.freeze([
  {
    env_var_name: 'LITELLM_VKEY_TELEGRAM',
    aliases: ['mk-fast', 'mk-routine', 'mk-research', 'mk-reasoning', 'mk-vision', 'mk-voice'],
  },
  {
    env_var_name: 'LITELLM_VKEY_HERMES',
    aliases: ['mk-routine', 'mk-research', 'mk-reasoning', 'mk-code', 'mk-code-fallback', 'mk-local'],
  },
  {
    env_var_name: 'LITELLM_VKEY_OPENCODE',
    aliases: ['mk-code', 'mk-code-fallback', 'mk-fast', 'mk-local'],
  },
  { env_var_name: 'LITELLM_VKEY_N8N', aliases: ['mk-fast', 'mk-routine'] },
]);

/** Deployment name for position `index` in an alias chain. Index 0 is the alias itself. */
export function deploymentName(alias: ModelAlias, index: number): string {
  return index === 0 ? alias : `${alias}-fb${index}`;
}

function buildDeployment(alias: ModelAlias, modelId: string, index: number, premium: boolean): YamlMap {
  const model = findModel(modelId);
  if (!model) throw new Error(`litellm-config: ${modelId} is not in the provider registry`);
  const prefix = LITELLM_PROVIDER_PREFIX[model.provider];
  if (prefix === null) {
    throw new Error(
      `litellm-config: provider ${model.provider} has no verified LiteLLM prefix and must not be routed`,
    );
  }

  const params: Record<string, YamlValue> = {
    model: `${prefix}/${modelId}`,
    timeout: ALIAS_TIMEOUT_SECONDS[alias],
    num_retries: NUM_RETRIES,
  };
  if (model.provider === 'ollama') {
    // Local runtime, no credential. The env var holds a base URL, not a secret.
    params.api_base = `os.environ/${model.key_env}`;
  } else {
    params.api_key = `os.environ/${model.key_env}`;
  }

  return {
    model_name: deploymentName(alias, index),
    litellm_params: params,
    model_info: {
      mk_alias: alias,
      mk_role: index === 0 ? 'primary' : `fallback-${index}`,
      mk_provider: model.provider,
      mk_premium: premium,
      mk_pricing_verification: model.verification,
      mk_priceable: isPriceable(model),
      mk_context_tokens: model.context_tokens,
    },
  };
}

function buildModelList(): readonly YamlValue[] {
  const entries: YamlValue[] = [];
  for (const chain of ALIAS_MODEL_CHAINS) {
    chain.models.forEach((modelId, index) => {
      entries.push(buildDeployment(chain.alias, modelId, index, chain.premium));
    });
  }
  return entries;
}

function buildFallbackTable(): readonly YamlValue[] {
  return ALIAS_MODEL_CHAINS.filter((c) => c.models.length > 1).map((chain) => ({
    [chain.alias]: chain.models.slice(1).map((_m, i) => deploymentName(chain.alias, i + 1)),
  }));
}

function buildVirtualKeyBudgets(): readonly YamlValue[] {
  // Each worker is capped at an equal share of the MONTHLY WARNING figure, not the
  // hard stop, so the four workers together (4 x 2.50 = 10.00) still leave the
  // operator headroom below MONTHLY_HARD_STOP_USD before the proxy cuts off.
  const perWorker =
    Math.round((BUDGET.MONTHLY_WARNING_USD / WORKER_VIRTUAL_KEYS.length) * 100) / 100;
  return WORKER_VIRTUAL_KEYS.map((worker) => ({
    key_env_var_name: worker.env_var_name,
    max_budget: perWorker,
    budget_duration: '30d',
    models: [...worker.aliases],
  }));
}

export function buildLitellmConfig(): YamlMap {
  assertRegistryIntegrity();
  assertAliasIntegrity();
  const fallbacks = buildFallbackTable();

  return {
    '#1': 'GENERATED FILE — do not hand-edit.',
    '#2': 'Source of truth: packages/gateway/litellm-config.ts (+ provider-registry.ts, alias-routes.ts).',
    '#3': 'Regenerate: node packages/gateway/litellm-config.ts',
    '#4': '',
    '#5': 'Every credential below is an os.environ/<NAME> reference. This file contains',
    '#6': 'no secret values and the generator never reads one, so committing it is safe.',
    '#7': '',
    '#8': 'model_name is always an application alias. *-fbN entries are router-internal',
    '#9': 'fallback deployments; applications must never call them directly.',
    '#10': '',
    '#11': 'No api_base is set for hosted providers: the LiteLLM provider integration owns',
    '#12': 'the endpoint. The DashScope regional base is workspace-templated and MUST be',
    '#13': 'confirmed per account before production traffic. Baidu Qianfan is intentionally',
    '#14': 'absent — see LITELLM_PROVIDER_PREFIX in the generator for the reason.',
    '#15': '',
    '#16': 'mk_priceable: false means the model has no published price, so the cost',
    '#17': 'estimator refuses to price it and the budget guard blocks the call.',
    '#18': `Expected proxy port: ${SERVICE_PORTS.litellm}`,
    model_list: buildModelList(),
    '#19': '',
    '#20': 'Retry, timeout and fallback behaviour. Keys verified against LiteLLM docs.',
    litellm_settings: {
      num_retries: NUM_RETRIES,
      request_timeout: Math.min(300, BUDGET.MAX_EXECUTION_SECONDS),
      allowed_fails: ALLOWED_FAILS,
      cooldown_time: COOLDOWN_SECONDS,
      max_budget: BUDGET.MONTHLY_HARD_STOP_USD,
      budget_duration: '30d',
      fallbacks,
    },
    '#21': '',
    '#22': `Circuit breaker: ${ALLOWED_FAILS} failures take a deployment out of rotation for`,
    '#23': `${COOLDOWN_SECONDS}s, after which it is retried. max_fallbacks bounds the chain so a`,
    '#24': 'provider-wide outage cannot fan one request out across every deployment.',
    router_settings: {
      num_retries: NUM_RETRIES,
      timeout: Math.min(300, BUDGET.MAX_EXECUTION_SECONDS),
      allowed_fails: ALLOWED_FAILS,
      cooldown_time: COOLDOWN_SECONDS,
      max_fallbacks: 3,
      enable_pre_call_checks: true,
      fallbacks,
    },
    '#25': '',
    general_settings: {
      master_key: 'os.environ/LITELLM_MASTER_KEY',
      disable_reset_budget: false,
      fail_closed_budget_enforcement: true,
    },
    '#26': '',
    '#27': 'NOT READ BY LiteLLM. LiteLLM provisions per-key budgets through /key/generate,',
    '#28': 'not config.yaml, so this block is the declarative source of truth an operator',
    '#29': 'or provisioning script applies. Values derive from contracts/budget.ts.',
    '#30': `Derivation: MONTHLY_WARNING_USD (${BUDGET.MONTHLY_WARNING_USD}) / ${WORKER_VIRTUAL_KEYS.length} workers.`,
    '#31': `Proxy-level ceiling stays MONTHLY_HARD_STOP_USD (${BUDGET.MONTHLY_HARD_STOP_USD}).`,
    '#32': `Premium tiers enabled by default: ${BUDGET.PREMIUM_ENABLED_BY_DEFAULT}.`,
    mk_virtual_key_budgets: buildVirtualKeyBudgets(),
  };
}

export function renderLitellmYaml(): string {
  return emitYaml(buildLitellmConfig());
}

export const DEFAULT_YAML_PATH = path.join(import.meta.dirname, 'litellm.config.yaml');

export function writeLitellmYaml(outPath: string = DEFAULT_YAML_PATH): string {
  const yaml = renderLitellmYaml();
  writeFileSync(outPath, yaml, 'utf8');
  return outPath;
}

if (process.argv[1] === import.meta.filename) {
  const written = writeLitellmYaml();
  process.stdout.write(`wrote ${written}\n`);
}
