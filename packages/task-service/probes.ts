/**
 * Health probe plumbing: host metrics and the self-check short circuit.
 *
 * Why the short circuit exists: `HTTP_TARGETS` in packages/reliability/health.ts
 * includes `task-service` itself at `/health`. If this service answered `/health`
 * by making a real HTTP call to its own `/health`, the first request would recurse
 * until the socket pool or the stack gave out. A process that is executing the
 * handler is, by construction, alive — so the self target is answered from that
 * fact instead of from a network round trip. Every OTHER component is still probed
 * over the real network; nothing else is faked.
 */

import { statfsSync } from 'node:fs';
import { freemem, totalmem } from 'node:os';
import type { AsyncSqlClient } from '../contracts/sql.ts';
import { SERVICE_PORTS } from '../contracts/sql.ts';
import type { FetchLike, HostMetrics } from '../reliability/index.ts';

export interface SelfFetchOptions {
  readonly port: number;
  /** The real fetch used for every non-self target. */
  readonly fetch: FetchLike;
  /**
   * This service's own configured probe base URL (`TASK_SERVICE_BASE_URL`), when set.
   * Compared by ORIGIN, which is what makes a defaulted port safe.
   */
  readonly selfBaseUrl?: string | undefined;
}

const SELF_OK = Object.freeze({ ok: true, status: 200 });

/** Default ports, so a URL that omits its port still compares correctly. */
const DEFAULT_PORTS: Readonly<Record<string, number>> = Object.freeze({
  'http:': 80,
  'https:': 443,
});

/**
 * The port a URL actually resolves to. `URL.port` is EMPTY for a default port, so
 * `Number(parsed.port)` yields NaN for `http://task-service` and the naive comparison
 * silently fails.
 */
export function effectivePort(parsed: URL): number | null {
  if (parsed.port !== '') return Number(parsed.port);
  return DEFAULT_PORTS[parsed.protocol] ?? null;
}

function parseUrl(url: string): URL | null {
  try {
    return new URL(url);
  } catch {
    return null;
  }
}

/**
 * Is this probe URL pointing back at this very process?
 *
 * Two independent tests, because either can be the one that matches:
 *  1. ORIGIN equality against the configured `TASK_SERVICE_BASE_URL`. `URL.origin`
 *     normalises a defaulted port, so `http://task-service` and `http://task-service:80`
 *     compare equal — this is the case the port-only check got wrong.
 *  2. Effective-port equality against the port this process listens on, which covers
 *     `loopbackEndpoints()` and any host that reaches us on our own port.
 */
export function isSelfProbe(url: string, options: SelfFetchOptions): boolean {
  const parsed = parseUrl(url);
  if (parsed === null) return false;

  if (options.selfBaseUrl !== undefined && options.selfBaseUrl.trim() !== '') {
    const base = parseUrl(options.selfBaseUrl.trim());
    if (base !== null && base.origin === parsed.origin) return true;
  }

  return effectivePort(parsed) === options.port;
}

/**
 * Answers this service's own health target without a network hop.
 *
 * If `/health` answered by really fetching its own `/health`, the first request would
 * recurse until the socket pool or the stack gave out — and a health endpoint that hangs
 * is worse than one that fails. A process executing this handler is alive by construction,
 * so the self target is answered from that fact. Every other component is probed for real.
 */
export function createSelfAwareFetch(options: SelfFetchOptions): FetchLike {
  return async (url: string, init?: { readonly method?: string; readonly signal?: AbortSignal }) => {
    if (isSelfProbe(url, options)) return SELF_OK;
    return options.fetch(url, init);
  };
}

/** Disk usage percentage for the filesystem holding `path`, or null when unreadable. */
export function diskUsedPct(path: string): number | null {
  try {
    const stats = statfsSync(path);
    const total = Number(stats.blocks);
    const free = Number(stats.bavail);
    if (!Number.isFinite(total) || total <= 0) return null;
    return Math.round(((total - free) / total) * 100);
  } catch {
    return null;
  }
}

export function ramUsedPct(): number {
  const total = totalmem();
  if (total <= 0) return 0;
  return Math.round(((total - freemem()) / total) * 100);
}

export async function queueDepth(sql: AsyncSqlClient): Promise<number> {
  const row = await sql.get<{ n: number }>("SELECT COUNT(*) AS n FROM tasks WHERE state = 'queued'");
  return row === undefined ? 0 : Number(row.n);
}

/**
 * Real host metrics. An unreadable disk reports 100% rather than 0%: the health
 * aggregate must not read "plenty of space" from a failed measurement.
 */
export function createHostMetricsReader(
  sql: AsyncSqlClient,
  statePath: string,
): () => Promise<HostMetrics> {
  return async (): Promise<HostMetrics> =>
    Object.freeze({
      disk_used_pct: diskUsedPct(statePath) ?? 100,
      ram_used_pct: ramUsedPct(),
      queue_depth: await queueDepth(sql),
    });
}

/** The port this service listens on, per the frozen contract. */
export const SELF_PORT = SERVICE_PORTS.task_service;
