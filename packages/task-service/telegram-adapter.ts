/**
 * The seam Team E's dispatcher expects: `TaskService`, `ApprovalLookup` and
 * `DispatchDeps.currentPayloadHash` from packages/telegram/dispatcher.ts,
 * implemented against this service.
 *
 * `TaskService` and the payload-hash resolver speak HTTP, so the Telegram layer
 * needs no database credential — Contract 2 and the trust topology both require
 * that. `ApprovalLookup.findByTokenHash` is provided in-process over the
 * `AsyncSqlClient`, for a Telegram layer co-located with this service.
 *
 * WORTH REVISITING, now that the constraint that forced this is gone. This lookup was
 * in-process because the interface used to be synchronous and an HTTP call cannot be. It is
 * async now (B-10), so it *could* become an HTTP route — which the trust topology would prefer,
 * since it would leave the Telegram layer with no database credential at all. That change was
 * deliberately NOT made here: a route accepting a token hash and returning an approval record is
 * a lookup oracle that needs its own threat analysis, and bundling it into an async migration
 * would have hidden a security-relevant design decision inside a refactor. Recorded rather than
 * done.
 *
 * TOKEN ENCODING (decision D-0008): core mints the one-time token as base64url, so a
 * real token now fits Telegram's 64-byte `callback_data` and can travel in an inline
 * keyboard button. The earlier hex encoding could not, and that seam is closed — proved
 * end to end in telegram-adapter.test.ts, which pushes a service-minted token through
 * Team E's `buildCallbackData` and `verifyCallback` and then spends it on the HTTP
 * decide route. A regression guard on this side asserts the hex form of the same entropy
 * would still overflow, so a revert fails the build rather than surfacing in production
 * as a button that does nothing.
 *
 * B-17 IS NOW CLOSED, and closed in the direction this package argued for. Team E made
 * `approval: { approvalId, token }` REQUIRED on an approve/reject `ControlRequest`, so a
 * token-less decision cannot even be constructed. `control()` therefore applies decisions
 * for real now, by spending the token on `POST /approvals/:id/decide` — the same guarded
 * route as before. No token-less decision path was added, because that path would be a
 * bypass of Contract 4 for anyone who reached the port. The runtime guard below still
 * refuses a malformed decision, since a JavaScript caller can ignore the type.
 */

import type { ApprovalRecord } from '../contracts/approval.ts';
import type { AsyncSqlClient } from '../contracts/sql.ts';
import type { ApprovalLookup } from '../telegram/approval-card.ts';
import type {
  ApprovalEvidence,
  ControlRequest,
  ReportRequest,
  TaskAck,
  TaskService as TelegramTaskService,
  TaskSubmission,
} from '../telegram/dispatcher.ts';
import { MK_SECRET_HEADER } from './server.ts';
import { UNRESOLVABLE_PAYLOAD_HASH } from './routes.ts';

export interface ClientOptions {
  /** e.g. http://mk-task-service:8080 */
  readonly baseUrl: string;
  /** TELEGRAM_WEBHOOK_SECRET. Sent as a header, never logged. */
  readonly secret: string;
  readonly fetchImpl?: typeof fetch;
}

const APPROVAL_COLUMNS = `id, task_id, action, description, payload_hash, token_hash, state,
  requested_by, decided_by, reason, created_at, expires_at, decided_at`;

function request(
  options: ClientOptions,
  method: string,
  pathname: string,
  body?: unknown,
): Promise<Response> {
  const impl = options.fetchImpl ?? fetch;
  return impl(`${options.baseUrl}${pathname}`, {
    method,
    headers: {
      'content-type': 'application/json',
      [MK_SECRET_HEADER]: options.secret,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function readJson(response: Response): Promise<Record<string, unknown>> {
  try {
    return (await response.json()) as Record<string, unknown>;
  } catch {
    return {};
  }
}

/**
 * Resolver for `DispatchDeps.currentPayloadHash`. Returns the sentinel rather than
 * null on every failure path, so no consumer can read the answer as "no binding
 * required"; the Telegram layer treats a non-sha256 value as a mismatch.
 */
export function createPayloadHashResolver(
  options: ClientOptions,
): (taskId: string) => Promise<string> {
  return async (taskId: string): Promise<string> => {
    try {
      const response = await request(options, 'GET', `/tasks/${encodeURIComponent(taskId)}/payload-hash`);
      const body = await readJson(response);
      if (!response.ok || typeof body.payload_hash !== 'string') return UNRESOLVABLE_PAYLOAD_HASH;
      return body.payload_hash;
    } catch {
      return UNRESOLVABLE_PAYLOAD_HASH;
    }
  };
}

/**
 * In-process approval lookup by token hash, over the async client.
 *
 * This function is why blocker B-10 stayed open after the service-layer port: while
 * `ApprovalLookup` was synchronous, this had to take the synchronous `SqlClient`, which cannot
 * be implemented against PostgreSQL — so on the production database the inline-keyboard
 * approval flow had no working lookup at all.
 *
 * The regex below guards the sha256 HASH, which is 64 hex characters and is unaffected by
 * D-0008 — do not "fix" it to match the base64url token shape. The raw token is never
 * stored and never reaches this function.
 */
export function createApprovalLookup(client: AsyncSqlClient): ApprovalLookup {
  return Object.freeze({
    findByTokenHash: async (tokenHash: string): Promise<ApprovalRecord | undefined> => {
      if (!/^[0-9a-f]{64}$/.test(tokenHash)) return undefined;
      const row = await client.get<Record<string, unknown>>(
        `SELECT ${APPROVAL_COLUMNS} FROM approvals WHERE token_hash = ?`,
        [tokenHash],
      );
      if (row === undefined) return undefined;
      return {
        id: String(row.id),
        task_id: String(row.task_id),
        action: row.action as ApprovalRecord['action'],
        description: String(row.description),
        payload_hash: String(row.payload_hash),
        token_hash: String(row.token_hash),
        state: row.state as ApprovalRecord['state'],
        requested_by: String(row.requested_by),
        decided_by: row.decided_by === null || row.decided_by === undefined ? null : String(row.decided_by),
        reason: row.reason === null || row.reason === undefined ? null : String(row.reason),
        created_at: String(row.created_at),
        expires_at: String(row.expires_at),
        decided_at: row.decided_at === null || row.decided_at === undefined ? null : String(row.decided_at),
      };
    },
  });
}

const REPORT_PATH: Readonly<Record<string, string>> = Object.freeze({
  status: '/status',
  tasks: '/tasks?state=queued',
  cost: '/cost',
  health: '/health',
});

/**
 * Reports this service genuinely cannot answer. Saying so is the point: a
 * confident-sounding empty answer is indistinguishable from a working feature.
 */
const UNSUPPORTED_REPORT: Readonly<Record<string, string>> = Object.freeze({
  agents: 'No agent registry exists in this build: no worker process has ever been dispatched to.',
  backups: 'Backup status is owned by the reliability backup job, not by task-service.',
  updates: 'Update status is owned by the reliability update pipeline, not by task-service.',
});

function summarise(kind: string, status: number, body: Record<string, unknown>): string {
  if (status !== 200) {
    return `${kind} unavailable (HTTP ${status}): ${String(body.reason ?? 'no detail')}`;
  }
  return `${kind}: ${JSON.stringify(body)}`;
}

/** Implements packages/telegram/dispatcher.ts `TaskService` over HTTP. */
export function createTelegramTaskService(options: ClientOptions): TelegramTaskService {
  const submit = async (input: TaskSubmission): Promise<TaskAck> => {
    const response = await request(options, 'POST', '/tasks', {
      id: input.idempotency_key,
      type: 'task.received',
      idempotency_key: input.idempotency_key,
      task_id: null,
      actor: input.operator,
      occurred_at: new Date().toISOString(),
      payload: {
        goal: input.goal,
        intent: input.decision.intent,
        risk: input.decision.risk,
        project: input.decision.project,
        model_alias: input.decision.model_alias,
        source: input.source,
      },
    });
    const body = await readJson(response);
    if (!response.ok || typeof body.task_id !== 'string') {
      throw new Error(`task intake refused (HTTP ${response.status}): ${String(body.reason ?? 'no detail')}`);
    }
    const gated = body.requires_approval === true;
    return {
      task_id: body.task_id,
      message: gated
        ? `Task ${body.task_id} created and held for approval.`
        : `Task ${body.task_id} queued.`,
    };
  };

  const report = async (input: ReportRequest): Promise<string> => {
    const unsupported = UNSUPPORTED_REPORT[input.kind];
    if (unsupported !== undefined) return unsupported;
    if (input.kind === 'task') {
      if (input.taskId === undefined) return 'A task id is required.';
      const response = await request(options, 'GET', `/tasks/${encodeURIComponent(input.taskId)}`);
      return summarise('task', response.status, await readJson(response));
    }
    const pathname = REPORT_PATH[input.kind];
    if (pathname === undefined) return `Unknown report: ${input.kind}`;
    const response = await request(options, 'GET', pathname);
    return summarise(input.kind, response.status, await readJson(response));
  };

  const control = async (input: ControlRequest): Promise<string> => {
    if (input.kind === 'approve' || input.kind === 'reject') {
      // The type makes `approval` mandatory; this guard covers a JavaScript caller that
      // ignores the type. A decision without evidence is refused, never applied.
      const evidence = input.approval as ApprovalEvidence | undefined;
      if (
        evidence === undefined ||
        evidence === null ||
        typeof evidence.approvalId !== 'string' ||
        typeof evidence.token !== 'string' ||
        evidence.approvalId === '' ||
        evidence.token === ''
      ) {
        return `A ${input.kind} decision requires its approval id and one-time token. Refused.`;
      }
      const response = await request(
        options,
        'POST',
        `/approvals/${encodeURIComponent(evidence.approvalId)}/decide`,
        {
          token: evidence.token,
          decision: input.kind,
          decided_by: input.operator,
          ...(input.reason === undefined ? {} : { reason: input.reason }),
        },
      );
      const body = await readJson(response);
      if (!response.ok) {
        // A failure reason is an ApprovalFailureReason code, never the token.
        return `Decision refused: ${String(body.reason ?? 'no detail')}.`;
      }
      return `Approval ${String(body.state ?? 'decided')} for task ${input.taskId}.`;
    }
    if (input.kind === 'cancel') {
      if (input.taskId === undefined) return 'A task id is required to cancel.';
      const response = await request(options, 'POST', '/internal/tasks/cancel', {
        task_id: input.taskId,
        actor: input.operator,
        reason: input.reason ?? 'cancelled by operator',
      });
      const body = await readJson(response);
      return response.ok
        ? `Task ${input.taskId} cancelled (state transition only; nothing was drained).`
        : `Cancel refused (HTTP ${response.status}): ${String(body.reason ?? 'no detail')}`;
    }
    const pathname = input.kind === 'emergency-stop' ? '/control/stop' : '/control/resume';
    const response = await request(options, 'POST', pathname, {
      actor: input.operator,
      reason: input.reason ?? `${input.kind} requested by operator`,
    });
    const body = await readJson(response);
    if (!response.ok) {
      return `${input.kind} failed (HTTP ${response.status}): ${String(body.reason ?? 'no detail')}`;
    }
    return input.kind === 'emergency-stop'
      ? `Emergency stop engaged. ${String((body.marked_for_cancellation as unknown[] | undefined)?.length ?? 0)} task(s) marked for cancellation. Read-only commands still answer.`
      : 'System resumed. Intake is open.';
  };

  return Object.freeze({ submit, report, control });
}
