/**
 * Telegram Bot API transport boundary.
 * Owner: Team E (E1). Zero dependencies — hand-rolled over global fetch.
 *
 * Every outbound call goes through this interface so the whole bot is testable
 * offline with a recording fake. Supplying TELEGRAM_BOT_TOKEN is the only step
 * needed to make the real transport live.
 *
 * The bot token appears in the request URL, so every error string produced here
 * is scrubbed before it leaves this module.
 */

import type { InlineKeyboardMarkup } from './approval-card.ts';

export const TELEGRAM_API_ORIGIN = 'https://api.telegram.org';
export const BOT_TOKEN_ENV = 'TELEGRAM_BOT_TOKEN';
export const WEBHOOK_SECRET_ENV = 'TELEGRAM_WEBHOOK_SECRET';
export const WEBHOOK_URL_ENV = 'TELEGRAM_WEBHOOK_URL';
export const ALLOWED_USER_IDS_ENV = 'TELEGRAM_ALLOWED_USER_IDS';

export const DEFAULT_TRANSPORT_TIMEOUT_MS = 10_000;

export interface OutboundMessage {
  readonly chat_id: string | number;
  readonly text: string;
  readonly parse_mode?: 'MarkdownV2' | 'HTML';
  readonly reply_markup?: InlineKeyboardMarkup;
  readonly disable_notification?: boolean;
  readonly reply_to_message_id?: number;
}

export interface CallbackAnswer {
  readonly callback_query_id: string;
  readonly text?: string;
  readonly show_alert?: boolean;
}

export interface EditReplyMarkup {
  readonly chat_id: string | number;
  readonly message_id: number;
  readonly reply_markup?: InlineKeyboardMarkup;
}

export interface TransportResult {
  readonly ok: boolean;
  readonly method: string;
  /** Scrubbed. Never contains the bot token. */
  readonly error?: string;
}

export interface TelegramTransport {
  readonly sendMessage: (message: OutboundMessage) => Promise<TransportResult>;
  readonly answerCallbackQuery: (answer: CallbackAnswer) => Promise<TransportResult>;
  readonly editMessageReplyMarkup: (edit: EditReplyMarkup) => Promise<TransportResult>;
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface FetchTransportConfig {
  readonly token: string;
  readonly origin?: string;
  readonly fetchImpl?: FetchLike;
  readonly timeoutMs?: number;
}

/** Removes the bot token (and anything token-shaped) from a string. */
export function scrubToken(text: string, token: string): string {
  const withoutToken = token.length > 0 ? text.split(token).join('[REDACTED_BOT_TOKEN]') : text;
  return withoutToken.replace(/\b\d{6,12}:[A-Za-z0-9_-]{20,}\b/g, '[REDACTED_BOT_TOKEN]');
}

/**
 * Real Bot API transport. Not exercised in this build: no TELEGRAM_BOT_TOKEN and
 * no public webhook host exist in this environment.
 */
export function createFetchTransport(config: FetchTransportConfig): TelegramTransport {
  if (typeof config.token !== 'string' || config.token.trim().length === 0) {
    throw new Error(`${BOT_TOKEN_ENV} is not configured`);
  }
  const token = config.token.trim();
  const origin = config.origin ?? TELEGRAM_API_ORIGIN;
  const timeoutMs = config.timeoutMs ?? DEFAULT_TRANSPORT_TIMEOUT_MS;
  const doFetch: FetchLike =
    config.fetchImpl ??
    ((input, init) => fetch(input, init));

  const call = async (method: string, body: unknown): Promise<TransportResult> => {
    const url = `${origin}/bot${token}/${method}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await doFetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (!response.ok) {
        return { ok: false, method, error: `http_${response.status}` };
      }
      const parsed = (await response.json()) as { ok?: boolean; description?: string };
      if (parsed.ok !== true) {
        const description = parsed.description ?? 'unknown_api_error';
        return { ok: false, method, error: scrubToken(description, token) };
      }
      return { ok: true, method };
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'transport_failure';
      return { ok: false, method, error: scrubToken(message, token) };
    } finally {
      clearTimeout(timer);
    }
  };

  return Object.freeze({
    sendMessage: (message: OutboundMessage) => call('sendMessage', message),
    answerCallbackQuery: (answer: CallbackAnswer) => call('answerCallbackQuery', answer),
    editMessageReplyMarkup: (edit: EditReplyMarkup) => call('editMessageReplyMarkup', edit),
  });
}

export interface SetWebhookRequest {
  readonly method: 'POST';
  readonly url: string;
  readonly body: {
    readonly url: string;
    readonly secret_token: string;
    readonly allowed_updates: readonly string[];
    readonly drop_pending_updates: boolean;
    readonly max_connections: number;
  };
}

/**
 * Builds — but does NOT send — the setWebhook request.
 * This is the exact go-live call. It is returned as data so it can be reviewed
 * and asserted on without any network access.
 */
export function buildSetWebhookRequest(config: {
  readonly token: string;
  readonly webhookUrl: string;
  readonly secret: string;
  readonly origin?: string;
}): SetWebhookRequest {
  if (config.token.trim().length === 0) throw new Error(`${BOT_TOKEN_ENV} is not configured`);
  if (!/^https:\/\//.test(config.webhookUrl)) {
    throw new Error(`${WEBHOOK_URL_ENV} must be an https URL`);
  }
  if (config.secret.length < 16) throw new Error(`${WEBHOOK_SECRET_ENV} is too short`);
  return Object.freeze({
    method: 'POST',
    url: `${config.origin ?? TELEGRAM_API_ORIGIN}/bot${config.token.trim()}/setWebhook`,
    body: Object.freeze({
      url: config.webhookUrl,
      secret_token: config.secret,
      allowed_updates: Object.freeze(['message', 'edited_message', 'callback_query']),
      drop_pending_updates: true,
      max_connections: 10,
    }),
  });
}

export interface TransportReadiness {
  readonly ready: boolean;
  /** Missing environment variable NAMES. Never values. */
  readonly missing: readonly string[];
}

/** Reports what is missing before the bot can talk to Telegram. */
export function describeTransportReadiness(
  env: Readonly<Record<string, string | undefined>>,
): TransportReadiness {
  const required = [BOT_TOKEN_ENV, WEBHOOK_SECRET_ENV, WEBHOOK_URL_ENV, ALLOWED_USER_IDS_ENV];
  const missing = required.filter((name) => {
    const value = env[name];
    return value === undefined || value.trim().length === 0;
  });
  return Object.freeze({ ready: missing.length === 0, missing: Object.freeze(missing) });
}
