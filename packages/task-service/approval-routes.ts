/**
 * Contract 4 handlers: creating an approval, deciding one, and answering the
 * payload-binding question in both of the shapes its callers ask it.
 *
 * The bound payload is ALWAYS derived from the stored task, never from a request
 * body, so a caller cannot choose what its approval authorises. At decision time
 * the payload is re-derived and re-hashed, so an approval issued for one payload is
 * spent on that payload or on nothing.
 */

import { ACTIONS_REQUIRING_APPROVAL, APPROVAL_TTL_SECONDS } from '../contracts/approval.ts';
import type { ApprovalAction, ApprovalRecord } from '../contracts/approval.ts';
import { approvalPayloadFor, approvalPayloadHashFor } from './classify.ts';
import { UNRESOLVABLE_PAYLOAD_HASH, bodyRecord, ok, refuse } from './route-kit.ts';
import type { RouteContext, RouteResponse } from './route-kit.ts';

const MAX_DESCRIPTION_LENGTH = 2_000;
const MAX_ACTOR_LENGTH = 200;
const MAX_REASON_LENGTH = 500;

/** Approval projection safe to return: no raw token, no token hash. */
export function approvalView(approval: ApprovalRecord): Readonly<Record<string, unknown>> {
  return Object.freeze({
    approval_id: approval.id,
    task_id: approval.task_id,
    action: approval.action,
    description: approval.description,
    payload_hash: approval.payload_hash,
    state: approval.state,
    requested_by: approval.requested_by,
    decided_by: approval.decided_by,
    reason: approval.reason,
    created_at: approval.created_at,
    expires_at: approval.expires_at,
    decided_at: approval.decided_at,
  });
}

/**
 * Creates an approval for an existing task, as automation/n8n/workflows 01 and 05
 * call it. Returns the raw one-time token exactly once — see the note in intake.ts
 * for why this response, and only the approval-creating responses, may carry it.
 */
export async function handleCreateApproval(ctx: RouteContext): Promise<RouteResponse> {
  const record = bodyRecord(ctx.body);
  const taskId = typeof record.task_id === 'string' ? record.task_id : null;
  const action = typeof record.action === 'string' ? record.action : null;
  const requestedBy = typeof record.requested_by === 'string' ? record.requested_by.trim() : '';
  const description = typeof record.description === 'string' ? record.description.trim() : '';

  if (taskId === null) return refuse(400, 'task_id is required');
  if (action === null || !(ACTIONS_REQUIRING_APPROVAL as readonly string[]).includes(action)) {
    return refuse(400, `action must be one of: ${ACTIONS_REQUIRING_APPROVAL.join(', ')}`);
  }
  if (requestedBy.length === 0) return refuse(400, 'requested_by is required');
  if (description.length === 0) return refuse(400, 'description is required');

  const task = await ctx.services.tasks.getTask(taskId);
  if (task === undefined) return refuse(404, 'task not found');

  const ttl =
    typeof record.ttl_seconds === 'number' &&
    Number.isInteger(record.ttl_seconds) &&
    record.ttl_seconds > 0
      ? record.ttl_seconds
      : APPROVAL_TTL_SECONDS;

  const requested = await ctx.services.approvals.requestApproval({
    taskId,
    action: action as ApprovalAction,
    description: description.slice(0, MAX_DESCRIPTION_LENGTH),
    payload: approvalPayloadFor(task),
    requestedBy: requestedBy.slice(0, MAX_ACTOR_LENGTH),
    ttlSeconds: ttl,
  });

  ctx.services.log({ level: 'info', event: 'approval_requested', detail: requested.approval.id });
  return {
    status: 201,
    body: { ...approvalView(requested.approval), approval_token: requested.token },
  };
}

const DECISION_STATUS: Readonly<Record<string, number>> = Object.freeze({
  not_found: 404,
  expired: 410,
  already_decided: 409,
  token_mismatch: 403,
  payload_mismatch: 409,
  self_approval: 403,
  unauthorized_user: 403,
});

/** Delegates to core's ApprovalService, which owns every refusal reason. */
export async function handleDecide(ctx: RouteContext): Promise<RouteResponse> {
  const record = bodyRecord(ctx.body);
  const token = typeof record.token === 'string' ? record.token : null;
  const decidedBy = typeof record.decided_by === 'string' ? record.decided_by.trim() : '';
  const decision = record.decision;

  if (token === null || token.length === 0) return refuse(400, 'token is required');
  if (decision !== 'approve' && decision !== 'reject') {
    return refuse(400, 'decision must be "approve" or "reject"');
  }
  if (decidedBy.length === 0) return refuse(400, 'decided_by is required');

  const approvalId = ctx.params.id ?? '';
  const approval = await ctx.services.approvals.getApproval(approvalId);
  if (approval === undefined) return refuse(404, 'not_found');

  const task = await ctx.services.tasks.getTask(approval.task_id);
  if (task === undefined) {
    // What would execute cannot be re-derived, so the binding cannot be proved.
    return refuse(409, 'payload_mismatch', { detail: 'the approved task no longer exists' });
  }

  const outcome = await ctx.services.approvals.decide({
    approvalId,
    token,
    payloadAtDecisionTime: approvalPayloadFor(task),
    decidedBy: decidedBy.slice(0, MAX_ACTOR_LENGTH),
    decision,
    ...(typeof record.reason === 'string' ? { reason: record.reason.slice(0, MAX_REASON_LENGTH) } : {}),
  });

  if (!outcome.ok) {
    ctx.services.log({ level: 'warn', event: 'approval_refused', detail: outcome.reason });
    return refuse(DECISION_STATUS[outcome.reason] ?? 403, outcome.reason);
  }
  ctx.services.log({ level: 'info', event: 'approval_decided', detail: outcome.approval.state });
  return ok({ ok: true, ...approvalView(outcome.approval) });
}

/**
 * The approval-keyed form: what is bound, what is current, and whether they agree.
 * The FULL hash is returned, never a truncation — a truncated hash is cheap to
 * collide against, which is the reason Contract 4 insists on the whole thing.
 */
export async function handleApprovalPayloadHash(ctx: RouteContext): Promise<RouteResponse> {
  const approvalId = ctx.params.id ?? '';
  const approval = await ctx.services.approvals.getApproval(approvalId);
  if (approval === undefined) {
    return {
      status: 404,
      body: {
        ok: false,
        reason: 'not_found',
        approval_id: approvalId,
        payload_hash: UNRESOLVABLE_PAYLOAD_HASH,
        matches: false,
      },
    };
  }
  const task = await ctx.services.tasks.getTask(approval.task_id);
  if (task === undefined) {
    return {
      status: 409,
      body: {
        ok: false,
        reason: 'task_missing',
        approval_id: approvalId,
        payload_hash: UNRESOLVABLE_PAYLOAD_HASH,
        matches: false,
      },
    };
  }
  const current = approvalPayloadHashFor(task);
  return ok({
    ok: true,
    approval_id: approvalId,
    task_id: task.id,
    payload_hash: current,
    bound_payload_hash: approval.payload_hash,
    matches: current === approval.payload_hash,
  });
}

/**
 * The task-keyed form. `DispatchDeps.currentPayloadHash` in
 * packages/telegram/dispatcher.ts is keyed by TASK id, and its resolver treats
 * anything that is not a 64-character sha256 hex as a mismatch — so the sentinel
 * refuses by construction for an unknown task.
 */
export async function handleTaskPayloadHash(ctx: RouteContext): Promise<RouteResponse> {
  const taskId = ctx.params.id ?? '';
  const task = await ctx.services.tasks.getTask(taskId);
  if (task === undefined) {
    return {
      status: 404,
      body: {
        ok: false,
        reason: 'not_found',
        task_id: taskId,
        payload_hash: UNRESOLVABLE_PAYLOAD_HASH,
        matches: false,
      },
    };
  }
  return ok({ ok: true, task_id: taskId, payload_hash: approvalPayloadHashFor(task) });
}
