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
import type { SqlClient } from '../contracts/sql.ts';
import { SERVICE_PORTS } from '../contracts/sql.ts';
import type { FetchLike, HostMetrics } from '../reliability/index.ts';

export interface SelfFetchOptions {
  readonly port: number;
  /** The real fetch used for every non-self target. */
  readonly fetch: FetchLike;
}

const SELF_OK = Object.freeze({ ok: true, status: 200 });

export function createSelfAwareFetch(options: SelfFetchOptions): FetchLike {
  return async (url: string, init?: { readonly method?: string; readonly signal?: AbortSignal }) => {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return options.fetch(url, init);
    }
    if (Number(parsed.port) === options.port) return SELF_OK;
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

export function queueDepth(sql: SqlClient): number {
  const row = sql.get<{ n: number }>("SELECT COUNT(*) AS n FROM tasks WHERE state = 'queued'");
  return row === undefined ? 0 : Number(row.n);
}

/**
 * Real host metrics. An unreadable disk reports 100% rather than 0%: the health
 * aggregate must not read "plenty of space" from a failed measurement.
 */
export function createHostMetricsReader(
  sql: SqlClient,
  statePath: string,
): () => Promise<HostMetrics> {
  return async (): Promise<HostMetrics> =>
    Object.freeze({
      disk_used_pct: diskUsedPct(statePath) ?? 100,
      ram_used_pct: ramUsedPct(),
      queue_depth: queueDepth(sql),
    });
}

/** The port this service listens on, per the frozen contract. */
export const SELF_PORT = SERVICE_PORTS.task_service;
