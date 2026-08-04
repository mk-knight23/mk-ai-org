import test from 'node:test';
import assert from 'node:assert/strict';
import { ALLOWED_PROVIDERS, findProhibitedMatches } from '../contracts/models.ts';
import {
  PROVIDER_MODELS,
  REGISTRY_NOTES,
  assertRegistryIntegrity,
  describeVerification,
  findModel,
  isPriceable,
  modelsForProvider,
  requiredKeyEnvNames,
} from './provider-registry.ts';

test('registry is structurally sound', () => {
  assert.doesNotThrow(() => assertRegistryIntegrity());
  assert.ok(PROVIDER_MODELS.length >= 20, 'expected broad provider coverage');
});

test('every provider on the allowed list has at least one model, and nothing else appears', () => {
  const providers = new Set(PROVIDER_MODELS.map((m) => m.provider));
  for (const allowed of ALLOWED_PROVIDERS) {
    assert.ok(modelsForProvider(allowed).length > 0, `${allowed} has no registry entry`);
  }
  for (const seen of providers) {
    assert.ok(
      (ALLOWED_PROVIDERS as readonly string[]).includes(seen),
      `${seen} is not an allowed provider`,
    );
  }
});

test('no registry row leaks a prohibited provider reference', () => {
  for (const model of PROVIDER_MODELS) {
    const text = [model.model_id, model.api_base, model.key_env, model.verified_source ?? ''].join(
      ' ',
    );
    assert.deepEqual(
      findProhibitedMatches(text),
      [],
      `${model.model_id} references a prohibited provider`,
    );
  }
});

test('key_env holds env var NAMES only, never anything that looks like a value', () => {
  for (const model of PROVIDER_MODELS) {
    assert.match(model.key_env, /^[A-Z][A-Z0-9_]*$/, `${model.model_id} key_env is not a NAME`);
    assert.ok(!/[=:/]/.test(model.key_env), `${model.model_id} key_env looks like a value`);
  }
  assert.deepEqual(requiredKeyEnvNames(), [
    'DASHSCOPE_API_KEY',
    'DEEPSEEK_API_KEY',
    'MINIMAX_API_KEY',
    'MOONSHOT_API_KEY',
    'OLLAMA_BASE_URL',
    'QIANFAN_API_KEY',
    'ZAI_API_KEY',
  ]);
});

test('unverified rows carry null pricing and verified rows carry a source and a date', () => {
  let docCount = 0;
  let unverifiedCount = 0;
  for (const model of PROVIDER_MODELS) {
    if (model.verification === 'unverified') {
      unverifiedCount += 1;
      assert.equal(model.usd_per_mtok_in, null, `${model.model_id} unverified but priced`);
      assert.equal(model.usd_per_mtok_out, null, `${model.model_id} unverified but priced`);
      assert.equal(isPriceable(model), false);
      continue;
    }
    docCount += 1;
    assert.ok(model.verified_source, `${model.model_id} has no source`);
    assert.match(model.verified_source ?? '', /^https:\/\/|^http:\/\//);
    assert.match(model.verified_at ?? '', /^\d{4}-\d{2}-\d{2}$/);
    assert.equal(typeof model.usd_per_mtok_in, 'number');
    assert.equal(typeof model.usd_per_mtok_out, 'number');
    assert.ok((model.usd_per_mtok_in as number) >= 0);
    assert.ok((model.usd_per_mtok_out as number) >= 0);
  }
  assert.ok(docCount > 0, 'at least some pricing must be documentation-verified');
  assert.ok(unverifiedCount > 0, 'honesty check: unverified rows should exist, not be papered over');
});

test('every model carries a caveat note that says what is not known', () => {
  for (const model of PROVIDER_MODELS) {
    const note = REGISTRY_NOTES.get(model.model_id);
    assert.ok(note && note.length > 20, `${model.model_id} note is missing or too thin`);
  }
});

test('a model claiming tool support cites the page that proved it', () => {
  for (const model of PROVIDER_MODELS.filter((m) => m.supports_tools)) {
    const note = REGISTRY_NOTES.get(model.model_id) ?? '';
    assert.match(
      note,
      /[Tt]ool calling verified at https:\/\//,
      `${model.model_id} claims tool support without citing evidence`,
    );
  }
});

test('spot check: DeepSeek flash pricing matches what the vendor page said', () => {
  const model = findModel('deepseek-v4-flash');
  assert.ok(model);
  assert.equal(model.usd_per_mtok_in, 0.14);
  assert.equal(model.usd_per_mtok_out, 0.28);
  assert.equal(model.context_tokens, 1_000_000);
  assert.equal(model.verification, 'doc');
});

test('spot check: MiniMax speech stays unpriceable because it bills per character', () => {
  const model = findModel('speech-2.8-hd');
  assert.ok(model);
  assert.equal(model.verification, 'unverified');
  assert.equal(isPriceable(model), false);
  assert.match(REGISTRY_NOTES.get('speech-2.8-hd') ?? '', /PER CHARACTER/);
});

test('describeVerification surfaces provenance and refuses to invent a price', () => {
  assert.match(describeVerification('kimi-k3'), /\[doc\].*in \$3\/Mtok.*platform\.kimi\.ai/);
  assert.match(describeVerification('qwen3-vl-plus'), /pricing UNVERIFIED/);
  assert.match(describeVerification('no-such-model'), /NOT IN REGISTRY/);
});

test('findModel is exact and does not fuzzy-match', () => {
  assert.equal(findModel('glm-4.7')?.model_id, 'glm-4.7');
  assert.equal(findModel('glm-4.7 '), undefined);
  assert.equal(findModel('GLM-4.7'), undefined);
});
