/**
 * The route contract shared by every handler file.
 *
 * `requiresSecret` is deliberately derived from a short, explicit list of
 * unauthenticated probe paths rather than from a per-route flag: a route added to
 * the table is authenticated BY DEFAULT and cannot forget the check. The three
 * exceptions are the paths infrastructure calls without a header — the compose
 * healthcheck (`/healthz`), the reliability aggregate's own target (`/health`), and
 * n8n's database probe (`/internal/health/postgres`), all verified against
 * automation/n8n/workflows/03-health-monitor.json, which sends no headers on them.
 */

import type { Services } from './wiring.ts';

/**
 * Returned in place of a payload hash whenever the real one cannot be resolved.
 * NOT null and NOT a hash: a caller comparing it against a bound sha256 always
 * gets a mismatch, and a caller that would treat `null` as "no binding required"
 * still refuses. Fail closed, in both directions.
 */
export const UNRESOLVABLE_PAYLOAD_HASH = 'payload-hash-unavailable';

/** Paths served without the shared secret. Everything else requires it. */
export const PUBLIC_PATHS: readonly string[] = Object.freeze([
  '/healthz',
  '/health',
  '/internal/health/postgres',
]);

export interface RouteResponse {
  readonly status: number;
  readonly body: unknown;
}

export interface RouteContext {
  readonly services: Services;
  readonly params: Readonly<Record<string, string>>;
  readonly query: URLSearchParams;
  /** Parsed JSON body, or undefined when the request had none. */
  readonly body: unknown;
}

export interface Route {
  readonly method: string;
  /** Pattern with `:name` segments. */
  readonly path: string;
  readonly handler: (ctx: RouteContext) => RouteResponse | Promise<RouteResponse>;
}

export function requiresSecret(route: Route): boolean {
  return !PUBLIC_PATHS.includes(route.path);
}

export function ok(body: unknown): RouteResponse {
  return { status: 200, body };
}

export function refuse(
  status: number,
  reason: string,
  extra: Record<string, unknown> = {},
): RouteResponse {
  return { status, body: { ok: false, reason, ...extra } };
}

/** Narrows an unknown request body to a record without throwing. */
export function bodyRecord(body: unknown): Readonly<Record<string, unknown>> {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return Object.freeze({});
  return body as Readonly<Record<string, unknown>>;
}
