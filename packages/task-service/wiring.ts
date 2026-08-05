/**
 * The real object graph.
 *
 * Every dependency is injectable so a test can substitute a fake clock, a fake
 * id source, a fake fetch or an in-memory database — but the DEFAULTS are the
 * production objects, so the wired graph a test exercises is the same graph the
 * container starts. Nothing here is a stub.
 *
 * Startup order matters and is deliberate:
 *   1. open the database                (nothing works without state)
 *   2. apply migrations                 (schema before any service touches it)
 *   3. create the emergency-stop tables (durable flag; not part of schema.sql)
 *   4. construct the services
 *   5. honour MK_EMERGENCY_STOP=true    (a boot flag may ENGAGE a stop, never clear one)
 */

import { mkdirSync } from 'node:fs';
import path from 'node:path';
import type { AsyncSqlClient, SqlClient } from '../contracts/sql.ts';
import type { Clock, IdSource } from '../core/clock.ts';
import { systemClock, uuidSource } from '../core/clock.ts';
import { AsyncSqliteClient } from '../core/sql/async-sqlite-client.ts';
import { migrate } from '../core/migrate.ts';
import { TaskService } from '../core/task-service.ts';
import { ApprovalService } from '../core/approval-service.ts';
import { DeadLetterQueue } from '../core/dead-letter.ts';
import { IntegrationService } from '../core/integration-service.ts';
import { engageEmergencyStop, initEmergencyStop, isStopped, realTimer } from '../reliability/index.ts';
import type {
  Clock as MsClock,
  FetchLike,
  HealthEndpoints,
  HostMetrics,
  TimerFactory,
} from '../reliability/index.ts';
import type { TaskServiceConfig } from './config.ts';
import { createHostMetricsReader, createSelfAwareFetch } from './probes.ts';

export interface LogLine {
  readonly level: 'info' | 'warn' | 'error';
  readonly event: string;
  /** Must never contain a secret, an environment value or a raw token. */
  readonly detail?: string;
}

export type Logger = (entry: LogLine) => void;

/** Default logger: one JSON object per line on stdout. Structured, greppable, quiet. */
export const consoleLogger: Logger = (entry: LogLine): void => {
  process.stdout.write(`${JSON.stringify({ service: 'task-service', ...entry })}\n`);
};

export const silentLogger: Logger = (): void => {};

export interface WiringOverrides {
  readonly client?: AsyncSqlClient;
  readonly clock?: Clock;
  readonly ids?: IdSource;
  readonly msClock?: MsClock;
  readonly timer?: TimerFactory;
  readonly fetch?: FetchLike;
  readonly hostMetrics?: () => Promise<HostMetrics>;
  readonly endpoints?: HealthEndpoints;
  readonly log?: Logger;
}

export interface Services {
  readonly config: TaskServiceConfig;
  readonly client: AsyncSqlClient;
  /**
   * SQLITE-ONLY synchronous handle onto the same database, or null when the client was
   * injected rather than opened here.
   *
   * It exists for exactly one caller: `createApprovalLookup` in ./telegram-adapter.ts.
   * `ApprovalLookup.findByTokenHash` is declared SYNCHRONOUS in packages/telegram, so
   * that lookup cannot await, and `PgClient` offers no synchronous surface. This is the
   * residue of blocker B-10 after the D-0012 port: everything else in the service layer
   * now reaches the database through `client` and could run on PostgreSQL, but this one
   * seam still cannot. Closing it means making `ApprovalLookup` async, which is a change
   * to packages/telegram and was out of scope for this port.
   */
  readonly syncClient: SqlClient | null;
  readonly clock: Clock;
  readonly ids: IdSource;
  readonly msClock: MsClock;
  readonly timer: TimerFactory;
  readonly fetch: FetchLike;
  readonly hostMetrics: () => Promise<HostMetrics>;
  /** Per-component health probe base URLs (B-18). Defaults to the resolved config. */
  readonly endpoints: HealthEndpoints;
  readonly log: Logger;
  readonly tasks: TaskService;
  readonly approvals: ApprovalService;
  readonly deadLetters: DeadLetterQueue;
  readonly integrations: IntegrationService;
  readonly close: () => Promise<void>;
}

/** Fetch adapter over the global fetch, narrowed to what the health module needs. */
const globalFetchLike: FetchLike = async (url, init) => {
  const response = await fetch(url, { method: init?.method ?? 'GET', signal: init?.signal });
  return { ok: response.ok, status: response.status };
};

function openDatabase(config: TaskServiceConfig): AsyncSqliteClient {
  if (config.stateLocation !== ':memory:') {
    mkdirSync(path.dirname(config.stateLocation), { recursive: true });
  }
  return new AsyncSqliteClient({ location: config.stateLocation });
}

/**
 * Records how this service really works, so `/status` reports evidence rather
 * than an aspiration. `classify()` recomputes the classification from the
 * evidence; this code cannot inflate it.
 */
async function recordSelfIntegration(integrations: IntegrationService, config: TaskServiceConfig): Promise<void> {
  await integrations.record(
    'task-service',
    {
      ui_status: 'absent',
      backend_status: 'present',
      credential_status: config.sharedSecret.length > 0 ? 'present' : 'absent',
      verified_local: true,
      verified_staging: false,
      verified_production: false,
    },
    `HTTP surface on port ${config.port}; state backend ${config.databaseBackend} (blocker B-10: no Postgres port exists)`,
  );
}

/**
 * Builds the graph. Safe to call repeatedly against the same file: `migrate()` is
 * idempotent and detects drift, and `initEmergencyStop` uses CREATE TABLE IF NOT EXISTS.
 */
export async function buildServices(
  config: TaskServiceConfig,
  overrides: WiringOverrides = {},
): Promise<Services> {
  // Keep the concrete handle when we opened it: the Telegram seam needs its sync view.
  const opened = overrides.client === undefined ? openDatabase(config) : null;
  const client: AsyncSqlClient = overrides.client ?? (opened as AsyncSqliteClient);
  const clock = overrides.clock ?? systemClock;
  const ids = overrides.ids ?? uuidSource;
  const msClock = overrides.msClock ?? ((): number => clock.epochMs());
  const timer = overrides.timer ?? realTimer;
  const log = overrides.log ?? consoleLogger;

  await migrate(client, { dialect: 'sqlite' });
  await initEmergencyStop(client);

  const tasks = new TaskService({ client, clock, ids });
  const approvals = new ApprovalService({
    client,
    clock,
    ids,
    authorizedDeciders: config.authorizedDeciders,
  });
  const deadLetters = new DeadLetterQueue({ client, clock, ids });
  const integrations = new IntegrationService({ client, clock });
  await recordSelfIntegration(integrations, config);

  if (config.emergencyStopRequested && !await isStopped(client)) {
    await engageEmergencyStop(
      client,
      { actor: 'boot', reason: 'MK_EMERGENCY_STOP was true at startup' },
      { clock: msClock, newId: () => ids.next() },
    );
    log({ level: 'warn', event: 'emergency_stop_engaged_at_boot' });
  }

  const baseFetch = overrides.fetch ?? globalFetchLike;
  const endpoints = overrides.endpoints ?? config.healthEndpoints;

  return Object.freeze({
    config,
    client,
    syncClient: opened === null ? null : opened.sync,
    clock,
    ids,
    msClock,
    timer,
    fetch: createSelfAwareFetch({
      port: config.port,
      fetch: baseFetch,
      selfBaseUrl: endpoints['task-service'],
    }),
    hostMetrics: overrides.hostMetrics ?? createHostMetricsReader(client, config.stateLocation),
    endpoints,
    log,
    tasks,
    approvals,
    deadLetters,
    integrations,
    close: async (): Promise<void> => {
      await client.close();
    },
  });
}
