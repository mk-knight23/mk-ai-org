import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { MODEL_ALIASES, findProhibitedMatches } from '../contracts/models.ts';
import { BUDGET } from '../contracts/budget.ts';
import {
  DEFAULT_YAML_PATH,
  LITELLM_PROVIDER_PREFIX,
  buildLitellmConfig,
  deploymentName,
  renderLitellmYaml,
} from './litellm-config.ts';
import { extractModelNames, extractPairs } from './yaml-emit.ts';
import { ALIAS_MODEL_CHAINS } from './alias-routes.ts';

const YAML = renderLitellmYaml();
const NAMES = extractModelNames(YAML);
const PAIRS = extractPairs(YAML);

test('the emitted document round-trips every application alias as a model_name', () => {
  for (const alias of MODEL_ALIASES) {
    assert.ok(NAMES.includes(alias), `${alias} is missing from model_list`);
  }
  const expectedCount = ALIAS_MODEL_CHAINS.reduce((sum, c) => sum + c.models.length, 0);
  assert.equal(NAMES.length, expectedCount);
  assert.equal(new Set(NAMES).size, NAMES.length, 'deployment names must be unique');
});

test('no router-internal fallback name collides with a real alias', () => {
  const aliases = new Set<string>(MODEL_ALIASES);
  for (const name of NAMES) {
    if (aliases.has(name)) continue;
    assert.match(name, /-fb\d+$/, `${name} is neither an alias nor a -fbN deployment`);
    assert.ok(!aliases.has(name), `${name} shadows an alias`);
  }
});

test('every fallback target exists in model_list', () => {
  const config = buildLitellmConfig();
  const settings = config.litellm_settings as Record<string, unknown>;
  const table = settings.fallbacks as ReadonlyArray<Record<string, readonly string[]>>;
  assert.ok(table.length >= 1);
  const declared = new Set(NAMES);
  for (const row of table) {
    for (const [alias, targets] of Object.entries(row)) {
      assert.ok(declared.has(alias), `${alias} has fallbacks but is not a deployment`);
      assert.ok(targets.length >= 1, `${alias} has an empty fallback list`);
      for (const target of targets) {
        assert.ok(declared.has(target), `${alias} falls back to missing deployment ${target}`);
      }
    }
  }
});

test('the YAML contains zero prohibited provider references', () => {
  assert.deepEqual(findProhibitedMatches(YAML), []);
});

test('no secret value reaches the YAML — only os.environ NAME references', () => {
  let credentialRefs = 0;
  for (const [key, value] of PAIRS) {
    if (key === 'api_key' || key === 'master_key' || key === 'api_base') {
      assert.match(
        value,
        /^os\.environ\/[A-Z][A-Z0-9_]*$/,
        `${key} must be an os.environ/<NAME> reference, got ${value}`,
      );
      credentialRefs += 1;
    }
    // Nothing anywhere may look like a bearer token or a provider key literal.
    assert.ok(!/^sk-[A-Za-z0-9_-]{8,}$/.test(value), `${key} looks like a literal secret`);
    assert.ok(!/^[A-Za-z0-9_-]{40,}$/.test(value), `${key} looks like an opaque credential`);
  }
  assert.ok(credentialRefs >= 10, 'expected every deployment to reference a credential by name');
  assert.ok(!/BEGIN [A-Z ]*PRIVATE KEY/.test(YAML));
});

test('router settings carry a circuit breaker, a cooldown, retries and timeouts', () => {
  const config = buildLitellmConfig();
  const router = config.router_settings as Record<string, unknown>;
  assert.equal(typeof router.allowed_fails, 'number');
  assert.ok((router.allowed_fails as number) > 0);
  assert.equal(typeof router.cooldown_time, 'number');
  assert.ok((router.cooldown_time as number) > 0);
  assert.equal(typeof router.num_retries, 'number');
  assert.equal(typeof router.timeout, 'number');
  assert.equal(router.enable_pre_call_checks, true);
  assert.ok(Array.isArray(router.fallbacks));

  const settings = config.litellm_settings as Record<string, unknown>;
  assert.equal(settings.max_budget, BUDGET.MONTHLY_HARD_STOP_USD);
  assert.equal(settings.budget_duration, '30d');
  assert.ok((settings.request_timeout as number) <= BUDGET.MAX_EXECUTION_SECONDS);
});

test('general_settings references the master key by env NAME', () => {
  const config = buildLitellmConfig();
  const general = config.general_settings as Record<string, unknown>;
  assert.equal(general.master_key, 'os.environ/LITELLM_MASTER_KEY');
  assert.equal(general.fail_closed_budget_enforcement, true);
});

test('per-worker virtual key budgets derive from the frozen budget contract', () => {
  const config = buildLitellmConfig();
  const budgets = config.mk_virtual_key_budgets as ReadonlyArray<Record<string, unknown>>;
  assert.equal(budgets.length, 4);
  let total = 0;
  for (const entry of budgets) {
    assert.match(String(entry.key_env_var_name), /^LITELLM_VKEY_[A-Z0-9_]+$/);
    const max = entry.max_budget as number;
    assert.ok(max > 0);
    total += max;
    assert.equal(entry.budget_duration, '30d');
    const models = entry.models as readonly string[];
    assert.ok(models.length > 0);
    for (const alias of models) {
      assert.ok(
        (MODEL_ALIASES as readonly string[]).includes(alias),
        `worker key scoped to non-alias ${alias}`,
      );
    }
  }
  assert.equal(total, BUDGET.MONTHLY_WARNING_USD);
  assert.ok(total < BUDGET.MONTHLY_HARD_STOP_USD, 'worker budgets must leave headroom');
});

test('every routed provider has a verified LiteLLM prefix and Qianfan is not routed', () => {
  assert.equal(LITELLM_PROVIDER_PREFIX.qianfan, null);
  for (const [, value] of PAIRS.filter(([k]) => k === 'model')) {
    const prefix = value.split('/')[0];
    const known = Object.entries(LITELLM_PROVIDER_PREFIX)
      .filter(([, p]) => p !== null)
      .map(([, p]) => p as string);
    assert.ok(known.includes(prefix), `${value} uses an unverified provider prefix`);
  }
  assert.ok(!YAML.includes('qianfan/'), 'Qianfan has no verified prefix and must not be routed');
});

test('deployment naming is stable', () => {
  assert.equal(deploymentName('mk-fast', 0), 'mk-fast');
  assert.equal(deploymentName('mk-fast', 2), 'mk-fast-fb2');
});

test('the committed litellm.config.yaml is regenerated and in sync with the generator', () => {
  const onDisk = readFileSync(DEFAULT_YAML_PATH, 'utf8');
  assert.equal(
    onDisk,
    YAML,
    'litellm.config.yaml is stale — run: node packages/gateway/litellm-config.ts',
  );
});
