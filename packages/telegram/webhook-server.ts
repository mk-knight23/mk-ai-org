/**
 * node:http webhook receiver for the Telegram Bot API.
 * Owner: Team E (E1). Zero dependencies — no express, no framework.
 *
 * Telegram retries any non-2xx response, which would duplicate work, so once a
 * request is authenticated this server ALWAYS answers 200 and records failures
 * internally. Unauthenticated callers get 401 and are never retried by Telegram
 * because Telegram is not the caller.
 */

import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import {
  MAX_WEBHOOK_BODY_BYTES,
  validateSecretHeader,
  validateWebhookRequest,
} from './auth.ts';
import { handleUpdate } from './dispatcher.ts';
import type { DispatchDeps, LogEntry, UpdateOutcome } from './dispatcher.ts';

export const DEFAULT_WEBHOOK_PATH = '/telegram/webhook';
export const DEFAULT_DISPATCH_TIMEOUT_MS = 5_000;

export interface WebhookDeps extends DispatchDeps {
  /** TELEGRAM_WEBHOOK_SECRET value. Never logged. */
  readonly secret: string;
  readonly path?: string;
  readonly dispatchTimeoutMs?: number;
}

export type RequestHandler = (req: IncomingMessage, res: ServerResponse) => void;

function describeError(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message}`;
  return 'non_error_throw';
}

function respond(res: ServerResponse, status: number, body: string): void {
  if (res.writableEnded) return;
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('cache-control', 'no-store');
  res.end(body);
}

const OK_BODY = '{"ok":true}';
const EMPTY_BODY = '{}';

async function readBody(req: IncomingMessage, limit: number): Promise<string | null> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    size += buffer.byteLength;
    if (size > limit) return null;
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

type DispatchOutcome =
  | { readonly state: 'done'; readonly outcome: UpdateOutcome }
  | { readonly state: 'error' }
  | { readonly state: 'slow' };

/**
 * Runs the dispatch but never lets it hold the HTTP response open. A late or
 * failing dispatch is recorded; Telegram still gets its 200.
 */
async function raceDispatch(
  work: Promise<UpdateOutcome>,
  timeoutMs: number,
  log: (entry: LogEntry) => void,
): Promise<DispatchOutcome> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const settled: Promise<DispatchOutcome> = work.then(
    (outcome) => ({ state: 'done', outcome }) as DispatchOutcome,
    (error: unknown) => {
      log({ level: 'error', event: 'dispatch_failed', detail: describeError(error) });
      return { state: 'error' } as DispatchOutcome;
    },
  );
  const timeout = new Promise<DispatchOutcome>((resolve) => {
    timer = setTimeout(() => resolve({ state: 'slow' }), timeoutMs);
  });
  const result = await Promise.race([settled, timeout]);
  if (timer !== undefined) clearTimeout(timer);
  if (result.state === 'slow') {
    log({ level: 'error', event: 'dispatch_slow', detail: `>${timeoutMs}ms` });
  }
  return result;
}

export function createWebhookHandler(deps: WebhookDeps): RequestHandler {
  const path = deps.path ?? DEFAULT_WEBHOOK_PATH;
  const timeoutMs = deps.dispatchTimeoutMs ?? DEFAULT_DISPATCH_TIMEOUT_MS;

  return (req: IncomingMessage, res: ServerResponse): void => {
    void (async () => {
      try {
        if (req.method !== 'POST') {
          respond(res, 405, EMPTY_BODY);
          return;
        }
        const requestPath = new URL(req.url ?? '/', 'http://webhook.invalid').pathname;
        if (requestPath !== path) {
          respond(res, 404, EMPTY_BODY);
          return;
        }

        // Authenticate before reading the body so an unauthenticated caller
        // cannot make us buffer a megabyte.
        const headerCheck = validateSecretHeader(req.headers, deps.secret);
        if (!headerCheck.ok) {
          if (
            headerCheck.reason === 'secret_not_configured' ||
            headerCheck.reason === 'secret_too_short'
          ) {
            deps.log({ level: 'error', event: 'webhook_misconfigured', detail: headerCheck.reason });
            respond(res, 500, EMPTY_BODY);
            return;
          }
          deps.log({ level: 'warn', event: 'webhook_unauthenticated', detail: headerCheck.reason });
          respond(res, 401, EMPTY_BODY);
          return;
        }

        const body = await readBody(req, MAX_WEBHOOK_BODY_BYTES);
        if (body === null) {
          deps.log({ level: 'warn', event: 'webhook_body_too_large' });
          respond(res, 413, EMPTY_BODY);
          return;
        }

        const validation = validateWebhookRequest(req.headers, body, deps.secret);
        if (!validation.ok) {
          deps.log({ level: 'warn', event: 'webhook_rejected', detail: validation.reason });
          respond(res, validation.reason === 'body_too_large' ? 413 : 200, OK_BODY);
          return;
        }

        let update: unknown;
        try {
          update = JSON.parse(body);
        } catch (error: unknown) {
          // A retry cannot fix malformed JSON, so answer 200 and record it.
          deps.log({ level: 'error', event: 'webhook_bad_json', detail: describeError(error) });
          respond(res, 200, OK_BODY);
          return;
        }

        const result = await raceDispatch(handleUpdate(update, deps), timeoutMs, deps.log);
        if (result.state === 'done') {
          deps.log({ level: 'info', event: `outcome_${result.outcome.kind}` });
        }
        respond(res, 200, OK_BODY);
      } catch (error: unknown) {
        // Never let an internal failure turn into a Telegram retry storm.
        deps.log({ level: 'error', event: 'webhook_internal_error', detail: describeError(error) });
        respond(res, 200, OK_BODY);
      }
    })();
  };
}

export function createWebhookServer(deps: WebhookDeps): Server {
  const server = createServer(createWebhookHandler(deps));
  server.headersTimeout = 15_000;
  server.requestTimeout = 20_000;
  return server;
}
