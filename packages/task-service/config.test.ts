/**
 * Startup validation. A missing name must be a loud failure before the listener
 * binds — never a default, never a warning, never "it will work once someone sets
 * it". These tests also prove the service invents no environment variable name.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { SERVICE_PORTS } from '../contracts/sql.ts';
import {
  ConfigError,
  REQUIRED_DEFINED_ENV_NAMES,
  REQUIRED_ENV_NAMES,
  describeConfig,
  loadConfig,
} from './config.ts';
import { TEST_SECRET, testEnv } from './test-support.ts';

const STATE_DIR = '/var/lib/mk/events';

function env(overrides: Readonly<Record<string, string | undefined>> = {}): Record<string, string | undefined> {
  return { ...testEnv(STATE_DIR), ...overrides };
}

test('every required name is missing-checked, one at a time', async () => {
  for (const name of REQUIRED_ENV_NAMES) {
    const bag = env();
    delete bag[name];
    assert.throws(
      () => loadConfig(bag),
      (error: unknown) => {
        assert.ok(error instanceof ConfigError, `${name} must raise ConfigError`);
        assert.ok(error.names.includes(name), `${name} must be named in the failure`);
        assert.match(error.message, new RegExp(name));
        return true;
      },
      `missing ${name} must fail startup`,
    );

    // Present but empty is equally a misconfiguration.
    assert.throws(() => loadConfig(env({ [name]: '' })), ConfigError, `empty ${name} must fail`);
  }
});

test('TELEGRAM_ALLOWED_USER_IDS must be DEFINED but may be empty', async () => {
  for (const name of REQUIRED_DEFINED_ENV_NAMES) {
    const bag = env();
    delete bag[name];
    assert.throws(() => loadConfig(bag), ConfigError, `${name} must be defined`);
  }

  const config = loadConfig(env({ TELEGRAM_ALLOWED_USER_IDS: '' }));
  assert.deepEqual(config.authorizedDeciders, []);
});

test('the service reads only names that already exist in .env.example', async () => {
  const example = readFileSync(
    path.join(import.meta.dirname, '..', '..', '.env.example'),
    'utf8',
  );
  const declared = new Set(
    example
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith('#'))
      .map((line) => line.split('=')[0]),
  );
  for (const name of [...REQUIRED_ENV_NAMES, ...REQUIRED_DEFINED_ENV_NAMES]) {
    assert.ok(declared.has(name), `${name} is not declared in .env.example`);
  }
});

test('a PostgreSQL DATABASE_URL is refused, and the refusal echoes none of the value', async () => {
  const secretish = ['pa', 'ssw0rd', 'inurl'].join('');
  const url = `postgres://mk_app:${secretish}@db.internal:5432/mk`;
  assert.throws(
    () => loadConfig(env({ DATABASE_URL: url })),
    (error: unknown) => {
      assert.ok(error instanceof ConfigError);
      assert.match(error.message, /B-10/);
      assert.equal(error.message.includes(secretish), false, 'the message leaked the value');
      assert.equal(error.message.includes('db.internal'), false, 'the message leaked the host');
      return true;
    },
  );
});

test('a sqlite: or file: URL yields the absolute state path', async () => {
  const fromFile = loadConfig(env({ DATABASE_URL: 'file:/var/lib/mk/events/state.sqlite' }));
  assert.equal(fromFile.stateLocation, '/var/lib/mk/events/state.sqlite');
  const fromSqlite = loadConfig(env({ DATABASE_URL: 'sqlite:///var/lib/mk/state.sqlite' }));
  assert.equal(fromSqlite.stateLocation, '/var/lib/mk/state.sqlite');
  assert.throws(() => loadConfig(env({ DATABASE_URL: 'file:relative/state.sqlite' })), ConfigError);
});

test('the port comes from the frozen SERVICE_PORTS contract, not from the environment', async () => {
  const config = loadConfig(env({ PORT: '9999' }));
  assert.equal(config.port, SERVICE_PORTS.task_service);
  assert.equal(config.port, 8080);
});

test('policy flags must be exactly true or false', async () => {
  for (const name of ['MK_PREMIUM_MODELS_ENABLED', 'MK_EMERGENCY_STOP']) {
    assert.throws(() => loadConfig(env({ [name]: 'yes' })), ConfigError, `${name}=yes must fail`);
    assert.throws(() => loadConfig(env({ [name]: 'TRUE' })), ConfigError, `${name}=TRUE must fail`);
  }
  assert.equal(loadConfig(env({ MK_EMERGENCY_STOP: 'true' })).emergencyStopRequested, true);
  assert.equal(loadConfig(env({ MK_PREMIUM_MODELS_ENABLED: 'true' })).premiumEnabled, true);
});

test('a too-short shared secret fails startup', async () => {
  assert.throws(() => loadConfig(env({ TELEGRAM_WEBHOOK_SECRET: 'short' })), ConfigError);
});

test('describeConfig is safe to log: no secret, no path, no operator id', async () => {
  const config = loadConfig(env());
  const described = JSON.stringify(describeConfig(config));
  assert.equal(described.includes(TEST_SECRET), false);
  assert.equal(described.includes(config.stateLocation), false);
  for (const decider of config.authorizedDeciders) {
    assert.equal(described.includes(decider), false);
  }
  assert.match(described, /"shared_secret_configured":true/);
});
