/**
 * The gateway's single source of truth for which models exist, what they cost,
 * and how confident we are in those numbers.
 *
 * Everything here is derived from registry-data.ts. Nothing in this file invents
 * a fact. Callers that need money must go through isPriceable() first.
 */

import type { AllowedProvider, ProviderModel } from '../contracts/models.ts';
import { isAllowedProvider } from '../contracts/models.ts';
import { REGISTRY_ENTRIES, SOURCES, VERIFIED_AT } from './registry-data.ts';

export { SOURCES, VERIFIED_AT };

function withoutNote(entry: (typeof REGISTRY_ENTRIES)[number]): ProviderModel {
  const { note: _note, ...model } = entry;
  return Object.freeze(model);
}

/** Every model the gateway is allowed to address. */
export const PROVIDER_MODELS: readonly ProviderModel[] = Object.freeze(
  REGISTRY_ENTRIES.map(withoutNote),
);

/**
 * model_id -> the caveat that belongs with that row.
 * Read this before quoting a price to a human.
 */
export const REGISTRY_NOTES: ReadonlyMap<string, string> = new Map(
  REGISTRY_ENTRIES.map((e) => [e.model_id, e.note]),
);

const BY_ID: ReadonlyMap<string, ProviderModel> = new Map(
  PROVIDER_MODELS.map((m) => [m.model_id, m]),
);

export function findModel(modelId: string): ProviderModel | undefined {
  return BY_ID.get(modelId);
}

export function modelsForProvider(provider: AllowedProvider): readonly ProviderModel[] {
  return PROVIDER_MODELS.filter((m) => m.provider === provider);
}

/**
 * True only when both token rates are known numbers AND the row was doc/api verified.
 * A model that fails this MUST NOT be assigned a dollar figure anywhere.
 */
export function isPriceable(model: ProviderModel): boolean {
  return (
    model.verification !== 'unverified' &&
    typeof model.usd_per_mtok_in === 'number' &&
    typeof model.usd_per_mtok_out === 'number'
  );
}

/** Human-readable provenance line, caveat included. Used in reports, never in configs. */
export function describeVerification(modelId: string): string {
  const model = findModel(modelId);
  if (!model) return `${modelId}: NOT IN REGISTRY`;
  const price = isPriceable(model)
    ? `in $${model.usd_per_mtok_in}/Mtok, out $${model.usd_per_mtok_out}/Mtok`
    : 'pricing UNVERIFIED (null)';
  const note = REGISTRY_NOTES.get(modelId) ?? '';
  return `${modelId} [${model.verification}] ${price} — source ${model.verified_source ?? 'none'} read ${model.verified_at ?? 'never'}. ${note}`;
}

/** Distinct env var NAMES the registry depends on. Names only; never values. */
export function requiredKeyEnvNames(): readonly string[] {
  return Object.freeze([...new Set(PROVIDER_MODELS.map((m) => m.key_env))].sort());
}

/**
 * Structural self-check. Throws rather than letting a malformed row reach the router.
 * Called by the tests and by the config generator before it writes anything.
 */
export function assertRegistryIntegrity(): void {
  const seen = new Set<string>();
  for (const m of PROVIDER_MODELS) {
    if (!isAllowedProvider(m.provider)) {
      throw new Error(`registry: provider not on the allowed list: ${m.provider}`);
    }
    if (seen.has(m.model_id)) {
      throw new Error(`registry: duplicate model_id ${m.model_id}`);
    }
    seen.add(m.model_id);
    if (m.key_env !== m.key_env.toUpperCase() || m.key_env.length === 0) {
      throw new Error(`registry: key_env must be an UPPER_SNAKE env var NAME, got ${m.key_env}`);
    }
    if (m.verification === 'unverified') {
      if (m.usd_per_mtok_in !== null || m.usd_per_mtok_out !== null) {
        throw new Error(`registry: ${m.model_id} is unverified but carries a price`);
      }
    } else if (m.verified_source === null || m.verified_at === null) {
      throw new Error(`registry: ${m.model_id} claims ${m.verification} without a source and date`);
    }
    if (!REGISTRY_NOTES.has(m.model_id)) {
      throw new Error(`registry: ${m.model_id} has no caveat note`);
    }
  }
}
