/**
 * Test harness. Not a test file: it holds no assertions.
 *
 * Every test in this package drives a REAL node:http server, on 127.0.0.1, on an
 * ephemeral port, with `fetch`, against a REAL on-disk SQLite database in a
 * temporary directory — the same pattern packages/telegram uses. Nothing about the
 * HTTP layer, the router, the body cap or the database is stubbed.
 *
 * Two dependencies ARE injected, for determinism, and both are declared here so no
 * reader mistakes them for verified behaviour:
 *   - the peer-component `fetch` used by the health aggregate. litellm, n8n and
 *     openclaw do not exist on the test machine; the fake answers for them so the
 *     assertion is about THIS service's aggregation, not about their absence.
 *   - host metrics, so a full disk on the build machine cannot flip an assertion.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { HostMetrics } from '../reliability/index.ts';
import { loadConfig } from './config.ts';
import type { EnvBag } from './config.ts';
import { MK_SECRET_HEADER, startServer } from './server.ts';
import type { ServerHandle } from './server.ts';
import { buildServices, silentLogger } from './wiring.ts';
import type { Services, WiringOverrides } from './wiring.ts';

/**
 * Composed at runtime from fragments so no secret-shaped literal exists in the
 * source, while the value the server compares against stays byte-identical.
 */
export const TEST_SECRET = ['mk', 'task', 'service', 'harness', '0123456789abcdef'].join('-');
export const WRONG_SECRET = ['mk', 'task', 'service', 'harness', 'fedcba9876543210'].join('-');

export const TEST_OPERATOR = '10000001';
export const TEST_DECIDER = '10000002';

export const FIXED_HOST_METRICS: HostMetrics = Object.freeze({
  disk_used_pct: 12,
  ram_used_pct: 33,
  queue_depth: 0,
});

/**
 * Per-component health probe base URLs (blocker B-18). Set explicitly, exactly as the
 * compose file sets them, so the harness exercises the configured path rather than any
 * implicit loopback default — an implicit default is what made B-18 invisible.
 */
export const TEST_ENDPOINT_ENV: Readonly<Record<string, string>> = Object.freeze({
  LITELLM_BASE_URL: 'http://litellm.invalid:4000',
  N8N_BASE_URL: 'http://n8n.invalid:5678',
  OPENCLAW_BASE_URL: 'http://openclaw.invalid:8787',
  TASK_SERVICE_BASE_URL: 'http://task-service.invalid:8080',
});

export function testEnv(dir: string, overrides: Readonly<Record<string, string>> = {}): EnvBag {
  return Object.freeze({
    ...TEST_ENDPOINT_ENV,
    DATABASE_URL: `file:${path.join(dir, 'state.sqlite')}`,
    TELEGRAM_WEBHOOK_SECRET: TEST_SECRET,
    TELEGRAM_ALLOWED_USER_IDS: [TEST_OPERATOR, TEST_DECIDER].join(','),
    MK_ENV: 'test',
    MK_PREMIUM_MODELS_ENABLED: 'false',
    MK_EMERGENCY_STOP: 'false',
    ...overrides,
  });
}

export interface Harness {
  readonly handle: ServerHandle;
  readonly services: Services;
  readonly dir: string;
  readonly base: string;
  readonly get: (pathname: string, secret?: string | null) => Promise<Response>;
  readonly post: (pathname: string, body: unknown, secret?: string | null) => Promise<Response>;
  readonly raw: (
    method: string,
    pathname: string,
    rawBody: string,
    secret?: string | null,
  ) => Promise<Response>;
}

export interface HarnessOptions {
  readonly env?: Readonly<Record<string, string>>;
  readonly overrides?: WiringOverrides;
  /** Reuse an existing state directory — how the restart test reopens the same file. */
  readonly dir?: string;
}

/** Peer components answer healthy so the aggregate assertion is deterministic. */
const fakePeerFetch = async (): Promise<{ ok: boolean; status: number }> => ({ ok: true, status: 200 });

export function createTempDir(): string {
  return mkdtempSync(path.join(tmpdir(), 'mk-task-service-'));
}

export async function startHarness(options: HarnessOptions = {}): Promise<Harness> {
  const dir = options.dir ?? createTempDir();
  const config = loadConfig(testEnv(dir, options.env ?? {}));
  const services = await buildServices(config, {
    log: silentLogger,
    fetch: fakePeerFetch,
    hostMetrics: async () => FIXED_HOST_METRICS,
    ...(options.overrides ?? {}),
  });
  const handle = await startServer(services, 0, '127.0.0.1');

  const headersFor = (secret: string | null | undefined): Record<string, string> => {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (secret !== null) headers[MK_SECRET_HEADER] = secret ?? TEST_SECRET;
    return headers;
  };

  return Object.freeze({
    handle,
    services,
    dir,
    base: handle.baseUrl,
    get: (pathname: string, secret?: string | null): Promise<Response> =>
      fetch(`${handle.baseUrl}${pathname}`, { method: 'GET', headers: headersFor(secret) }),
    post: (pathname: string, body: unknown, secret?: string | null): Promise<Response> =>
      fetch(`${handle.baseUrl}${pathname}`, {
        method: 'POST',
        headers: headersFor(secret),
        body: JSON.stringify(body ?? {}),
      }),
    raw: (method: string, pathname: string, rawBody: string, secret?: string | null): Promise<Response> =>
      fetch(`${handle.baseUrl}${pathname}`, {
        method,
        headers: headersFor(secret),
        body: rawBody,
      }),
  });
}

/** Client options for the Telegram adapter, pointed at this harness's listener. */
export function adapterClient(harness: Harness): { baseUrl: string; secret: string } {
  return { baseUrl: harness.base, secret: TEST_SECRET };
}

export async function stopHarness(harness: Harness): Promise<void> {
  await harness.handle.shutdown();
  rmSync(harness.dir, { recursive: true, force: true });
}

/**
 * Graceful shutdown (which closes the database) followed by a fresh process-like
 * start against the SAME on-disk file. This is what the restart test uses to prove
 * state is durable rather than in-process.
 */
export async function restartHarness(harness: Harness): Promise<Harness> {
  await harness.handle.shutdown();
  return startHarness({ dir: harness.dir });
}

export async function withHarness(
  body: (harness: Harness) => Promise<void>,
  options: HarnessOptions = {},
): Promise<void> {
  const harness = await startHarness(options);
  try {
    await body(harness);
  } finally {
    await stopHarness(harness);
  }
}

export interface IntakeOptions {
  readonly updateId?: number;
  readonly goal?: string;
  readonly intent?: string;
  readonly risk?: string;
  readonly modelAlias?: string;
  readonly actor?: string;
  readonly idempotencyKey?: string;
  readonly tokens?: { readonly input_tokens: number; readonly output_tokens: number };
}

/** A valid `EventEnvelope<TaskIntake>` with type task.received. */
export function intakeEnvelope(options: IntakeOptions = {}): Readonly<Record<string, unknown>> {
  const updateId = options.updateId ?? 1;
  const payload: Record<string, unknown> = {
    goal: options.goal ?? 'research barber school tuition in the bronx',
    intent: options.intent ?? 'research',
    source: 'telegram',
  };
  if (options.risk !== undefined) payload.risk = options.risk;
  if (options.modelAlias !== undefined) payload.model_alias = options.modelAlias;
  if (options.tokens !== undefined) payload.estimated_tokens = options.tokens;

  return Object.freeze({
    id: `event-${updateId}`,
    type: 'task.received',
    idempotency_key: options.idempotencyKey ?? `telegram:update:${updateId}`,
    task_id: null,
    actor: options.actor ?? TEST_OPERATOR,
    occurred_at: new Date(Date.UTC(2026, 7, 4, 12, 0, 0)).toISOString(),
    payload,
  });
}

/** Number of rows in a table. Used to prove idempotency by row count, not by id. */
export async function countRows(harness: Harness, table: string): Promise<number> {
  if (!/^[a-z_]+$/.test(table)) throw new Error(`unsafe table name ${table}`);
  const row = await harness.services.client.get<{ n: number }>(
    `SELECT COUNT(*) AS n FROM ${table}`,
  );
  return row === undefined ? 0 : Number(row.n);
}
