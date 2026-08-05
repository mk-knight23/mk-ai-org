#!/usr/bin/env node
/**
 * The container entrypoint. `node:http` only — no express, no framework, no
 * dependency of any kind.
 *
 * Cross-cutting rules enforced here rather than in each handler:
 *  - the shared-secret header is checked BEFORE the body is read, so an
 *    unauthenticated caller can never make this process buffer a payload;
 *  - the body is capped, and exceeding the cap is a clean 413, not an OOM;
 *  - malformed JSON is a 400 and never reaches a handler, and no input path can
 *    take the process down: every request is wrapped;
 *  - an unknown route gets a bare 404 with no detail — a 404 that explains which
 *    routes DO exist is a free map of the service;
 *  - every response is JSON, `no-store`, and contains no secret, no environment
 *    value and no raw token (the one deliberate exception is documented in
 *    intake.ts: Contract 4's one-time approval token, on the two approval-creating
 *    responses only);
 *  - SIGTERM stops the listener, lets in-flight work finish, then closes the
 *    database.
 */

import { createServer } from 'node:http';
import type { IncomingHttpHeaders, IncomingMessage, Server, ServerResponse } from 'node:http';
import { Buffer } from 'node:buffer';
import { timingSafeCompare } from '../telegram/auth.ts';
import { loadConfig, describeConfig } from './config.ts';
import { ROUTES, matchRoute, requiresSecret } from './routes.ts';
import type { RouteResponse } from './routes.ts';
import { buildServices } from './wiring.ts';
import type { Services } from './wiring.ts';

/** Header the n8n workflows and the Telegram layer already send. */
export const MK_SECRET_HEADER = 'x-mk-webhook-secret';

/** Largest request body accepted. Task envelopes and reports are far smaller. */
export const MAX_BODY_BYTES = 64 * 1024;

export const HEADERS_TIMEOUT_MS = 15_000;
export const REQUEST_TIMEOUT_MS = 20_000;
export const SHUTDOWN_GRACE_MS = 10_000;

const JSON_HEADERS = Object.freeze({
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
});

function respond(res: ServerResponse, status: number, body: unknown): void {
  if (res.writableEnded) return;
  res.statusCode = status;
  for (const [name, value] of Object.entries(JSON_HEADERS)) res.setHeader(name, value);
  res.end(JSON.stringify(body ?? {}));
}

function headerValue(headers: IncomingHttpHeaders, name: string): string | undefined {
  const value = headers[name];
  if (value === undefined) return undefined;
  return Array.isArray(value) ? value[0] : value;
}

/** Constant-time shared-secret check. Reuses the Telegram layer's comparator. */
export function secretAccepted(headers: IncomingHttpHeaders, secret: string): boolean {
  const presented = headerValue(headers, MK_SECRET_HEADER);
  if (presented === undefined || presented.length === 0) return false;
  return timingSafeCompare(presented, secret);
}

type BodyRead =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly reason: 'too_large' };

async function readBody(req: IncomingMessage, limit: number): Promise<BodyRead> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    size += buffer.byteLength;
    if (size > limit) return { ok: false, reason: 'too_large' };
    chunks.push(buffer);
  }
  return { ok: true, text: Buffer.concat(chunks).toString('utf8') };
}

function describeError(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : 'non_error_throw';
}

export type RequestHandler = (req: IncomingMessage, res: ServerResponse) => void;

interface Counter {
  value: number;
}

function createHandler(services: Services, state: { closing: boolean }, inFlight: Counter): RequestHandler {
  return (req: IncomingMessage, res: ServerResponse): void => {
    inFlight.value += 1;
    void (async () => {
      try {
        if (state.closing) {
          respond(res, 503, { ok: false, reason: 'shutting_down' });
          return;
        }

        const url = new URL(req.url ?? '/', 'http://task-service.invalid');
        const match = matchRoute(req.method ?? 'GET', url.pathname);
        if (match === null) {
          respond(res, 404, {});
          return;
        }

        // Authenticate before reading any body.
        if (requiresSecret(match.route) && !secretAccepted(req.headers, services.config.sharedSecret)) {
          services.log({ level: 'warn', event: 'unauthenticated_request', detail: match.route.path });
          respond(res, 401, { ok: false, reason: 'unauthenticated' });
          return;
        }

        let body: unknown;
        if (req.method !== 'GET') {
          const read = await readBody(req, MAX_BODY_BYTES);
          if (!read.ok) {
            respond(res, 413, {
              ok: false,
              reason: `request body exceeds the ${MAX_BODY_BYTES}-byte limit`,
            });
            return;
          }
          if (read.text.trim().length > 0) {
            try {
              body = JSON.parse(read.text);
            } catch {
              respond(res, 400, { ok: false, reason: 'malformed JSON body' });
              return;
            }
          }
        }

        const result: RouteResponse = await match.route.handler({
          services,
          params: match.params,
          query: url.searchParams,
          body,
        });
        respond(res, result.status, result.body);
      } catch (error: unknown) {
        // Nothing an input can do takes this process down, and the caller learns
        // nothing about the internals beyond "it failed".
        services.log({ level: 'error', event: 'request_failed', detail: describeError(error) });
        respond(res, 500, { ok: false, reason: 'internal_error' });
      } finally {
        inFlight.value -= 1;
      }
    })();
  };
}

export interface ServerHandle {
  readonly server: Server;
  readonly services: Services;
  readonly port: number;
  readonly baseUrl: string;
  /** Graceful: stop accepting, finish in-flight work, close the database. */
  readonly shutdown: () => Promise<void>;
}

async function waitForDrain(inFlight: Counter, timeoutMs: number): Promise<void> {
  const started = Date.now();
  while (inFlight.value > 0 && Date.now() - started < timeoutMs) {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 10);
      timer.unref?.();
    });
  }
}

/** Binds the listener. Pass port 0 for an ephemeral port (what the tests use). */
export async function startServer(
  services: Services,
  port: number = services.config.port,
  host = '127.0.0.1',
): Promise<ServerHandle> {
  const state = { closing: false };
  const inFlight: Counter = { value: 0 };
  const server = createServer(createHandler(services, state, inFlight));
  server.headersTimeout = HEADERS_TIMEOUT_MS;
  server.requestTimeout = REQUEST_TIMEOUT_MS;

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve());
  });

  const address = server.address();
  const boundPort = address !== null && typeof address === 'object' ? address.port : port;

  let shutdownPromise: Promise<void> | null = null;
  const shutdown = async (): Promise<void> => {
    if (shutdownPromise !== null) return shutdownPromise;
    shutdownPromise = (async () => {
      state.closing = true;
      server.closeIdleConnections();
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      const hardStop = setTimeout(() => server.closeAllConnections(), SHUTDOWN_GRACE_MS);
      hardStop.unref?.();
      await closed;
      clearTimeout(hardStop);
      await waitForDrain(inFlight, SHUTDOWN_GRACE_MS);
      await services.close();
      services.log({ level: 'info', event: 'shutdown_complete' });
    })();
    return shutdownPromise;
  };

  return Object.freeze({
    server,
    services,
    port: boundPort,
    baseUrl: `http://${host}:${boundPort}`,
    shutdown,
  });
}

/**
 * Container entrypoint. A missing environment variable, an unusable DATABASE_URL
 * or a schema drift all fail here, loudly, before the listener binds.
 */
export async function main(): Promise<ServerHandle> {
  const config = loadConfig(process.env);
  const services = await buildServices(config);
  const handle = await startServer(services, config.port, '0.0.0.0');
  services.log({
    level: 'info',
    event: 'listening',
    detail: JSON.stringify({ ...describeConfig(config), routes: ROUTES.length }),
  });

  const stop = (signal: string): void => {
    services.log({ level: 'info', event: 'signal', detail: signal });
    void handle.shutdown().then(() => process.exit(0));
  };
  process.on('SIGTERM', () => stop('SIGTERM'));
  process.on('SIGINT', () => stop('SIGINT'));

  return handle;
}

if (process.argv[1] === import.meta.filename) {
  main().catch((error: unknown) => {
    process.stderr.write(`task-service failed to start: ${describeError(error)}\n`);
    process.exit(1);
  });
}
