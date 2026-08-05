/**
 * Startup configuration. THE ONLY place in this package that reads process.env.
 *
 * Rules encoded here:
 *  - A required name that is missing or empty is a STARTUP FAILURE. There is no
 *    default, no fallback and no "it will work once someone sets it later".
 *  - Every name below already exists in the repository's .env.example. No new
 *    variable name is invented by this service.
 *  - The listening port comes from the frozen SERVICE_PORTS contract, not from an
 *    environment variable, so the port cannot drift from what the compose file,
 *    the health aggregate and the n8n workflows all assume.
 *  - No error message, log line or response ever contains an environment VALUE.
 *    Names are safe to print; values are not, because DATABASE_URL carries a
 *    password and TELEGRAM_WEBHOOK_SECRET is the shared secret itself.
 */

import { SERVICE_PORTS } from '../contracts/sql.ts';
import { resolveHealthEndpoints } from '../reliability/index.ts';
import type { HealthEndpoints } from '../reliability/index.ts';
import { MIN_WEBHOOK_SECRET_LENGTH, parseAllowlist } from '../telegram/auth.ts';

/** Names that must be present AND non-empty. */
export const REQUIRED_ENV_NAMES: readonly string[] = Object.freeze([
  'DATABASE_URL',
  'TELEGRAM_WEBHOOK_SECRET',
  'MK_ENV',
  'MK_PREMIUM_MODELS_ENABLED',
  'MK_EMERGENCY_STOP',
]);

/**
 * Names that must be DEFINED but may be empty. TELEGRAM_ALLOWED_USER_IDS empty
 * means nobody may decide an approval — deliberate fail-closed behaviour, which
 * is why an empty string is legal and an undefined variable is not.
 */
export const REQUIRED_DEFINED_ENV_NAMES: readonly string[] = Object.freeze([
  'TELEGRAM_ALLOWED_USER_IDS',
]);

/** Accepted DATABASE_URL schemes for the Phase 1 synchronous SQLite core. */
export const SQLITE_URL_SCHEMES: readonly string[] = Object.freeze(['file:', 'sqlite:']);

export const BOOLEAN_ENV_VALUES: readonly string[] = Object.freeze(['true', 'false']);

export class ConfigError extends Error {
  readonly names: readonly string[];

  constructor(message: string, names: readonly string[] = []) {
    super(message);
    this.name = 'ConfigError';
    this.names = Object.freeze([...names]);
  }
}

export interface TaskServiceConfig {
  readonly port: number;
  /** MK_ENV. Safe to report: it is a label, not a credential. */
  readonly mkEnv: string;
  /** TELEGRAM_WEBHOOK_SECRET. NEVER logged, never echoed, never in a response. */
  readonly sharedSecret: string;
  /** Parsed TELEGRAM_ALLOWED_USER_IDS. Empty means no one may decide an approval. */
  readonly authorizedDeciders: readonly string[];
  /** Absolute SQLite file path derived from DATABASE_URL. */
  readonly stateLocation: string;
  /** Always 'sqlite' in this build. See blocker B-10. */
  readonly databaseBackend: string;
  readonly premiumEnabled: boolean;
  /** MK_EMERGENCY_STOP=true engages the durable stop at boot. It can never clear one. */
  readonly emergencyStopRequested: boolean;
  /**
   * One health probe base URL per HTTP component (blocker B-18). Resolved HERE, with every
   * other environment read, so no handler reaches for process.env at request time.
   *
   * These four names are deliberately NOT in the required set. An unset endpoint is not a
   * startup failure — it surfaces at probe time as that component reporting critical and
   * naming the variable that should have supplied it. Making them required would make that
   * fail-loud path unreachable, and a component that cannot report a configuration fault is
   * a component that quietly disappears from the health report.
   */
  readonly healthEndpoints: HealthEndpoints;
}

export type EnvBag = Readonly<Record<string, string | undefined>>;

function missingNames(env: EnvBag): readonly string[] {
  const missing: string[] = [];
  for (const name of REQUIRED_ENV_NAMES) {
    const value = env[name];
    if (value === undefined || value.length === 0) missing.push(name);
  }
  for (const name of REQUIRED_DEFINED_ENV_NAMES) {
    if (env[name] === undefined) missing.push(name);
  }
  return Object.freeze(missing);
}

function readBoolean(env: EnvBag, name: string): boolean {
  const raw = env[name];
  if (raw === undefined || !BOOLEAN_ENV_VALUES.includes(raw)) {
    throw new ConfigError(
      `${name} must be exactly "true" or "false"; refusing to guess a value for a policy flag`,
      [name],
    );
  }
  return raw === 'true';
}

/**
 * Derives the SQLite file path from DATABASE_URL.
 *
 * A PostgreSQL URL is refused LOUDLY rather than silently falling back to a local
 * file. The Phase 1 service layer is written against the synchronous `SqlClient`
 * contract, which cannot be implemented against PostgreSQL (blocker B-10, recorded
 * in packages/contracts/sql.ts). Starting anyway and quietly writing to SQLite
 * while the operator believes their data is in Postgres is the worst option
 * available, so it is not offered.
 *
 * Nothing derived from the value is included in the error text: DATABASE_URL
 * normally carries a password.
 */
export function stateLocationFrom(databaseUrl: string): string {
  for (const scheme of SQLITE_URL_SCHEMES) {
    if (!databaseUrl.startsWith(scheme)) continue;
    const rest = databaseUrl.slice(scheme.length).replace(/^\/\/+/, '/');
    if (!rest.startsWith('/')) {
      throw new ConfigError(
        'DATABASE_URL names a SQLite scheme but not an absolute path; use file:/absolute/path.sqlite',
        ['DATABASE_URL'],
      );
    }
    return decodeURIComponent(rest);
  }
  throw new ConfigError(
    'DATABASE_URL does not name a SQLite file. The Phase 1 service layer implements the ' +
      'synchronous SqlClient contract, which cannot run against PostgreSQL (blocker B-10), and ' +
      'this service will not pretend otherwise by silently using a local file. Set DATABASE_URL ' +
      `to one of: ${SQLITE_URL_SCHEMES.join(', ')} followed by an absolute path.`,
    ['DATABASE_URL'],
  );
}

/**
 * Validates the environment and returns a frozen config, or throws. Called once,
 * at startup, before any listener is bound.
 */
export function loadConfig(env: EnvBag = process.env): TaskServiceConfig {
  const missing = missingNames(env);
  if (missing.length > 0) {
    throw new ConfigError(
      `missing required environment variable(s): ${missing.join(', ')}. ` +
        'Every name is declared in .env.example; a missing name is a startup failure, not a default.',
      missing,
    );
  }

  const sharedSecret = env.TELEGRAM_WEBHOOK_SECRET as string;
  if (sharedSecret.length < MIN_WEBHOOK_SECRET_LENGTH) {
    throw new ConfigError(
      `TELEGRAM_WEBHOOK_SECRET is shorter than the ${MIN_WEBHOOK_SECRET_LENGTH}-character minimum`,
      ['TELEGRAM_WEBHOOK_SECRET'],
    );
  }

  return Object.freeze({
    port: SERVICE_PORTS.task_service,
    mkEnv: env.MK_ENV as string,
    sharedSecret,
    authorizedDeciders: parseAllowlist(env.TELEGRAM_ALLOWED_USER_IDS),
    stateLocation: stateLocationFrom(env.DATABASE_URL as string),
    databaseBackend: 'sqlite',
    premiumEnabled: readBoolean(env, 'MK_PREMIUM_MODELS_ENABLED'),
    emergencyStopRequested: readBoolean(env, 'MK_EMERGENCY_STOP'),
    healthEndpoints: resolveHealthEndpoints(env),
  });
}

/**
 * The ONLY representation of the config that may be logged or returned. It
 * contains no secret, no DATABASE_URL and no operator id.
 */
export function describeConfig(config: TaskServiceConfig): Readonly<Record<string, unknown>> {
  return Object.freeze({
    port: config.port,
    mk_env: config.mkEnv,
    database_backend: config.databaseBackend,
    shared_secret_configured: config.sharedSecret.length > 0,
    authorized_decider_count: config.authorizedDeciders.length,
    premium_models_enabled: config.premiumEnabled,
    emergency_stop_requested_at_boot: config.emergencyStopRequested,
    // Component NAMES only. A base URL is a configured value and never logged, both because
    // it is environment data and because a misconfigured one can carry credentials.
    health_endpoints_configured: Object.freeze(
      Object.entries(config.healthEndpoints)
        .filter(([, url]) => typeof url === 'string' && url.trim() !== '')
        .map(([name]) => name),
    ),
  });
}
