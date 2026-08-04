/**
 * OpenClaw integration boundary.
 * Owner: Team E (E2). Zero dependencies.
 *
 * STATUS: UI/INTERFACE ONLY — NOT VERIFIED AGAINST A RUNNING OpenClaw.
 * OpenClaw is not installed in this environment (no binary, no container
 * runtime). Nothing in this file has ever spoken to a real OpenClaw gateway.
 * See ./OPENCLAW.md for exactly what an operator must install and configure.
 *
 * Design rules that must survive the real integration:
 *  - No shell. This module never spawns a process; a goal is never interpolated
 *    into a command line. Transport is HTTP JSON only.
 *  - Tools are allowlisted here, before the request leaves us.
 *  - Model access goes to the gateway ALIAS endpoint, never a provider directly.
 */

import type { ModelAlias } from '../contracts/models.ts';

export const OPENCLAW_INTEGRATION_STATUS = 'interface-only-unverified';

export const OPENCLAW_TOKEN_ENV = 'OPENCLAW_GATEWAY_TOKEN';
export const MODEL_GATEWAY_URL_ENV = 'LITELLM_BASE_URL';
export const MODEL_GATEWAY_KEY_ENV = 'LITELLM_VKEY_TELEGRAM';
export const WORKSPACE_ENV = 'HERMES_WORKSPACE_DIR';

/**
 * Tools an OpenClaw session may use. Anything not listed is refused locally.
 * Deliberately excludes shell, process, network-write, and credential access.
 */
export const SAFE_TOOL_ALLOWLIST: readonly string[] = Object.freeze([
  'read_file',
  'write_file',
  'list_directory',
  'search_text',
  'http_get',
  'summarize',
]);

export const DENIED_TOOL_REASON = 'tool_not_allowlisted';

export function isToolAllowed(tool: string): boolean {
  return SAFE_TOOL_ALLOWLIST.includes(tool);
}

export function assertToolAllowed(tool: string): void {
  if (!isToolAllowed(tool)) {
    throw new Error(`${DENIED_TOOL_REASON}: ${tool}`);
  }
}

export interface OpenClawSession {
  readonly id: string;
  /** Absolute path of the isolated workspace the session may touch. */
  readonly workspace: string;
  readonly model_alias: ModelAlias;
  readonly created_at: string;
}

export interface OpenClawHealth {
  readonly reachable: boolean;
  readonly version: string | null;
  readonly detail: string;
}

export interface CreateSessionRequest {
  readonly task_id: string;
  readonly model_alias: ModelAlias;
  readonly workspace: string;
  readonly tools: readonly string[];
}

export interface PromptRequest {
  readonly session_id: string;
  /** Operator goal. Passed as data only — never interpolated into a command. */
  readonly goal: string;
  readonly max_iterations: number;
}

export interface PromptReply {
  readonly session_id: string;
  readonly output: string;
  readonly iterations: number;
  readonly tools_used: readonly string[];
  readonly truncated: boolean;
}

export interface OpenClawClient {
  readonly health: () => Promise<OpenClawHealth>;
  readonly createSession: (request: CreateSessionRequest) => Promise<OpenClawSession>;
  readonly sendPrompt: (request: PromptRequest) => Promise<PromptReply>;
  readonly listTools: () => Promise<readonly string[]>;
  readonly closeSession: (sessionId: string) => Promise<void>;
}

export interface OpenClawReadiness {
  readonly ready: boolean;
  /** Missing environment variable NAMES. Never values. */
  readonly missing: readonly string[];
  readonly status: string;
  readonly note: string;
}

export function describeOpenClawReadiness(
  env: Readonly<Record<string, string | undefined>>,
): OpenClawReadiness {
  const required = [
    OPENCLAW_TOKEN_ENV,
    MODEL_GATEWAY_URL_ENV,
    MODEL_GATEWAY_KEY_ENV,
    WORKSPACE_ENV,
  ];
  const missing = required.filter((name) => {
    const value = env[name];
    return value === undefined || value.trim().length === 0;
  });
  return Object.freeze({
    ready: false,
    missing: Object.freeze(missing),
    status: OPENCLAW_INTEGRATION_STATUS,
    note: 'OpenClaw has never been reached from this build. Treat as not implemented.',
  });
}

export interface HttpOpenClawConfig {
  readonly gatewayBaseUrl: string;
  readonly gatewayToken: string;
  readonly modelGatewayBaseUrl: string;
  readonly fetchImpl?: (input: string, init?: RequestInit) => Promise<Response>;
  readonly timeoutMs?: number;
}

/**
 * Real HTTP client. Unreachable in this environment by design: it refuses to be
 * constructed without explicit configuration, and it has never been run against
 * a live gateway. Written so that only configuration is missing.
 */
export function createHttpOpenClawClient(config: HttpOpenClawConfig): OpenClawClient {
  if (config.gatewayToken.trim().length === 0) {
    throw new Error(`${OPENCLAW_TOKEN_ENV} is not configured`);
  }
  if (!/^https?:\/\//.test(config.gatewayBaseUrl)) {
    throw new Error('gatewayBaseUrl must be an http(s) URL');
  }
  if (!/^https?:\/\//.test(config.modelGatewayBaseUrl)) {
    throw new Error(`${MODEL_GATEWAY_URL_ENV} must be an http(s) URL`);
  }
  const timeoutMs = config.timeoutMs ?? 30_000;
  const doFetch = config.fetchImpl ?? ((input: string, init?: RequestInit) => fetch(input, init));

  const call = async <T>(path: string, body: unknown): Promise<T> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await doFetch(`${config.gatewayBaseUrl}${path}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${config.gatewayToken}`,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (!response.ok) throw new Error(`openclaw_http_${response.status}`);
      return (await response.json()) as T;
    } finally {
      clearTimeout(timer);
    }
  };

  return Object.freeze({
    health: async () => call<OpenClawHealth>('/health', {}),
    createSession: async (request: CreateSessionRequest) => {
      for (const tool of request.tools) assertToolAllowed(tool);
      return call<OpenClawSession>('/sessions', {
        ...request,
        model_gateway_base_url: config.modelGatewayBaseUrl,
      });
    },
    sendPrompt: async (request: PromptRequest) => call<PromptReply>('/prompt', request),
    listTools: async () => call<readonly string[]>('/tools', {}),
    closeSession: async (sessionId: string) => {
      await call<unknown>('/sessions/close', { session_id: sessionId });
    },
  });
}

export interface FakeOpenClawOptions {
  readonly reachable?: boolean;
  readonly version?: string;
  /** Deterministic responder. Receives the goal as inert data. */
  readonly respond?: (goal: string) => string;
}

/**
 * In-process fake used by tests and by the operator-facing dry run.
 * It proves the boundary's contract; it proves nothing about OpenClaw itself.
 */
export function createFakeOpenClawClient(options: FakeOpenClawOptions = {}): OpenClawClient {
  const reachable = options.reachable ?? true;
  const sessions = new Map<string, OpenClawSession>();
  let counter = 0;

  return Object.freeze({
    health: async () =>
      Object.freeze({
        reachable,
        version: reachable ? (options.version ?? 'fake-0.0.0') : null,
        detail: reachable ? 'in-process fake' : 'fake configured as unreachable',
      }),
    createSession: async (request: CreateSessionRequest) => {
      if (!reachable) throw new Error('openclaw_unreachable');
      for (const tool of request.tools) assertToolAllowed(tool);
      counter += 1;
      const session: OpenClawSession = Object.freeze({
        id: `fake-session-${counter}`,
        workspace: request.workspace,
        model_alias: request.model_alias,
        created_at: new Date(0).toISOString(),
      });
      sessions.set(session.id, session);
      return session;
    },
    sendPrompt: async (request: PromptRequest) => {
      const session = sessions.get(request.session_id);
      if (session === undefined) throw new Error('openclaw_session_not_found');
      const output =
        options.respond === undefined
          ? `handled(${request.goal.length} chars)`
          : options.respond(request.goal);
      return Object.freeze({
        session_id: request.session_id,
        output,
        iterations: 1,
        tools_used: Object.freeze([]),
        truncated: false,
      });
    },
    listTools: async () => SAFE_TOOL_ALLOWLIST,
    closeSession: async (sessionId: string) => {
      sessions.delete(sessionId);
    },
  });
}
