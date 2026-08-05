/**
 * Per-component health endpoints. Owner: Team I (I1).
 *
 * WHY THIS FILE EXISTS — blocker B-18.
 * `runHealthChecks` used to take ONE `host` for every component and glue it to a port from
 * SERVICE_PORTS. That is only ever right on a single machine. Inside Docker Compose the
 * litellm, n8n and openclaw probes all resolved to 127.0.0.1 inside the task-service
 * container, so every remote component reported critical while being perfectly healthy.
 * A health check that is always red is worse than no health check: a real outage becomes
 * indistinguishable from the normal state, and the report gets ignored.
 *
 * The fix is one base URL per component, supplied by the caller. There is deliberately NO
 * implicit fallback: a component whose URL is missing or malformed reports critical and
 * names the environment variable that should have supplied it. Silently skipping the
 * component, or quietly probing loopback instead, is how a dependency disappears from a
 * health report while still looking fine.
 *
 * Env var names are fixed by `.env.example` and are not invented here.
 */

import { SERVICE_PORTS } from '../contracts/sql.ts';

/** The components reached over HTTP. postgres is reached through the injected SqlClient. */
export const HTTP_COMPONENTS = ['litellm', 'n8n', 'openclaw', 'task-service'] as const;
export type HttpComponentName = (typeof HTTP_COMPONENTS)[number];

/**
 * One base URL per component — scheme, host and port, optionally a path prefix.
 * Every key is required so a caller cannot omit a component by accident; the VALUE may be
 * undefined, and an undefined value is reported as missing configuration rather than skipped.
 */
export type HealthEndpoints = Readonly<Record<HttpComponentName, string | undefined>>;

/** Which environment variable supplies each base URL. These names come from `.env.example`. */
export const ENDPOINT_ENV_VARS: Readonly<Record<HttpComponentName, string>> = Object.freeze({
  litellm: 'LITELLM_BASE_URL',
  n8n: 'N8N_BASE_URL',
  openclaw: 'OPENCLAW_BASE_URL',
  'task-service': 'TASK_SERVICE_BASE_URL',
});

export type EndpointResolution =
  | { readonly ok: true; readonly base: string }
  | { readonly ok: false; readonly reason: string };

/** Trailing slashes are stripped so a base URL with or without one produces the same probe URL. */
function stripTrailingSlashes(url: string): string {
  let end = url.length;
  while (end > 0 && url[end - 1] === '/') end -= 1;
  return url.slice(0, end);
}

/**
 * Validates one component's base URL.
 *
 * The failure reason names the environment variable but NEVER echoes the configured value:
 * the reason string ends up inside a `health.check` event that is persisted and forwarded,
 * and a misconfigured URL is exactly the kind of place a credential gets pasted.
 */
export function resolveEndpoint(
  name: HttpComponentName,
  endpoints: HealthEndpoints | undefined,
): EndpointResolution {
  const envVar = ENDPOINT_ENV_VARS[name];
  // `endpoints` is typed as required, but a JavaScript caller — or a stale caller written
  // before B-18 — can still pass nothing. That must be reported, not thrown.
  const raw = endpoints === undefined || endpoints === null ? undefined : endpoints[name];

  if (typeof raw !== 'string' || raw.trim() === '') {
    return { ok: false, reason: `${name} endpoint not configured: ${envVar} is unset or empty` };
  }

  const trimmed = raw.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return {
      ok: false,
      reason: `${name} endpoint misconfigured: ${envVar} is not a valid absolute URL`,
    };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return {
      ok: false,
      reason: `${name} endpoint misconfigured: ${envVar} must be http: or https:, got ${parsed.protocol}`,
    };
  }

  // Credentials in a base URL would be handed to the transport on every probe and land in
  // whatever it logs. Refuse the endpoint rather than leak it once a minute.
  if (parsed.username !== '' || parsed.password !== '') {
    return {
      ok: false,
      reason: `${name} endpoint misconfigured: ${envVar} must not embed credentials`,
    };
  }

  return { ok: true, base: stripTrailingSlashes(trimmed) };
}

/** Joins a validated base URL to a probe path, preserving any path prefix on the base. */
export function buildProbeUrl(base: string, path: string): string {
  return `${stripTrailingSlashes(base)}${path}`;
}

/**
 * Reads the four base URLs out of an environment map. Missing names stay undefined and are
 * reported per component at probe time — this function never substitutes a default.
 */
export function resolveHealthEndpoints(
  env: Readonly<Record<string, string | undefined>>,
): HealthEndpoints {
  return Object.freeze({
    litellm: env[ENDPOINT_ENV_VARS.litellm],
    n8n: env[ENDPOINT_ENV_VARS.n8n],
    openclaw: env[ENDPOINT_ENV_VARS.openclaw],
    'task-service': env[ENDPOINT_ENV_VARS['task-service']],
  });
}

/**
 * Single-host convenience: every component on one hostname, ports taken from the frozen
 * SERVICE_PORTS contract rather than written out here.
 *
 * This is an EXPLICIT opt-in for the all-on-one-box deployment and for tests.
 * `runHealthChecks` never reaches for it on its own — an implicit loopback default is
 * precisely what made B-18 invisible.
 */
export function loopbackEndpoints(hostname: string = '127.0.0.1'): HealthEndpoints {
  return Object.freeze({
    litellm: `http://${hostname}:${SERVICE_PORTS.litellm}`,
    n8n: `http://${hostname}:${SERVICE_PORTS.n8n}`,
    openclaw: `http://${hostname}:${SERVICE_PORTS.openclaw}`,
    'task-service': `http://${hostname}:${SERVICE_PORTS.task_service}`,
  });
}
