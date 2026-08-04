import test from 'node:test';
import assert from 'node:assert/strict';
import { MODEL_ALIASES, isAllowedProvider } from '../contracts/models.ts';
import {
  ALIAS_MODEL_CHAINS,
  ALIAS_ROUTES,
  PREMIUM_RESERVE_MODEL_IDS,
  assertAliasIntegrity,
  chainFor,
  isAliasPriceable,
  primaryModelFor,
  routeFor,
} from './alias-routes.ts';
import { findModel } from './provider-registry.ts';

test('alias table is structurally sound and covers every contract alias exactly once', () => {
  assert.doesNotThrow(() => assertAliasIntegrity());
  assert.deepEqual(
    ALIAS_ROUTES.map((r) => r.alias).sort(),
    [...MODEL_ALIASES].sort(),
  );
  assert.equal(new Set(ALIAS_MODEL_CHAINS.map((c) => c.alias)).size, MODEL_ALIASES.length);
});

test('every alias has at least one fallback and every provider in every chain is allowed', () => {
  for (const alias of MODEL_ALIASES) {
    const route = routeFor(alias);
    assert.ok(route.fallback_providers.length >= 1, `${alias} has no fallback provider`);
    assert.ok(isAllowedProvider(route.primary_provider), `${alias} primary is not allowed`);
    for (const provider of route.fallback_providers) {
      assert.ok(isAllowedProvider(provider), `${alias} falls back to disallowed ${provider}`);
    }
    assert.ok(chainFor(alias).length >= 2, `${alias} chain is too short to fail over`);
  }
});

test('premium defaults to false everywhere', () => {
  for (const route of ALIAS_ROUTES) {
    assert.equal(route.premium, false, `${route.alias} must not default to premium`);
  }
});

test('no default chain reaches an expensive premium reserve model', () => {
  for (const chain of ALIAS_MODEL_CHAINS) {
    for (const modelId of chain.models) {
      assert.ok(
        !PREMIUM_RESERVE_MODEL_IDS.includes(modelId),
        `${chain.alias} routes to premium reserve ${modelId} while premium is ${chain.premium}`,
      );
    }
  }
  // The reserves must still exist in the registry, otherwise the guard is vacuous.
  for (const modelId of PREMIUM_RESERVE_MODEL_IDS) {
    assert.ok(findModel(modelId), `${modelId} is guarded but not in the registry`);
  }
});

test('every model id in every chain resolves to a real registry row', () => {
  for (const chain of ALIAS_MODEL_CHAINS) {
    for (const modelId of chain.models) {
      assert.ok(findModel(modelId), `${chain.alias} references unknown model ${modelId}`);
    }
  }
});

test('the directive mapping is implemented as specified', () => {
  assert.equal(routeFor('mk-fast').primary_provider, 'zai');
  assert.match(primaryModelFor('mk-fast'), /^glm-4\.7-flash/);
  assert.ok(chainFor('mk-fast').includes('deepseek-v4-flash'), 'mk-fast needs a DeepSeek flash hop');

  assert.equal(routeFor('mk-routine').primary_provider, 'deepseek');
  assert.equal(routeFor('mk-research').primary_provider, 'dashscope');
  assert.equal(routeFor('mk-code').primary_provider, 'moonshot');
  assert.match(primaryModelFor('mk-code'), /code/);
  assert.equal(routeFor('mk-code-fallback').primary_provider, 'zai');
  assert.equal(routeFor('mk-reasoning').primary_provider, 'zai');
  assert.equal(primaryModelFor('mk-reasoning'), 'glm-5.2');
  assert.equal(routeFor('mk-vision').primary_provider, 'dashscope');
  assert.match(primaryModelFor('mk-vision'), /-vl-/);
  assert.equal(routeFor('mk-voice').primary_provider, 'minimax');
  assert.match(primaryModelFor('mk-voice'), /^speech-/);
  assert.equal(routeFor('mk-local').primary_provider, 'ollama');
  assert.match(primaryModelFor('mk-local'), /^qwen3:/);
});

test('mk-code and mk-code-fallback are different vendors so one outage cannot stall all code work', () => {
  assert.notEqual(
    routeFor('mk-code').primary_provider,
    routeFor('mk-code-fallback').primary_provider,
  );
});

test('mk-local never leaves the machine', () => {
  for (const modelId of chainFor('mk-local')) {
    assert.equal(findModel(modelId)?.provider, 'ollama', `${modelId} would leak local work`);
  }
});

test('aliases whose primary has no published price are flagged, not hidden', () => {
  // These two are known-unpriceable today. The purpose string must say so, because
  // the budget guard will block them and an operator needs to know why.
  for (const alias of ['mk-vision', 'mk-voice'] as const) {
    assert.equal(isAliasPriceable(alias), false);
    assert.match(routeFor(alias).purpose, /unpriceable|per character/i);
  }
  for (const alias of ['mk-fast', 'mk-routine', 'mk-research', 'mk-code', 'mk-reasoning'] as const) {
    assert.equal(isAliasPriceable(alias), true, `${alias} primary should have a verified price`);
  }
});

test('unknown alias lookups fail loudly', () => {
  // @ts-expect-error deliberately passing an alias outside the contract union
  assert.throws(() => chainFor('mk-nope'), /no chain for alias/);
});
