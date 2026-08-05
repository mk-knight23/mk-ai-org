/**
 * The route table, the task handlers, and the matcher.
 *
 * The table is the single registry of the HTTP surface: `server.ts` dispatches
 * through it, `requiresSecret()` derives authentication from it, and the test suite
 * enumerates it — so a route added here is authenticated by default AND covered by
 * the authentication test the moment it is registered.
 *
 * Approval handlers live in ./approval-routes.ts, and the control, health and report
 * handlers in ./control.ts, so no file in this package grows past reviewable size.
 */

import { TASK_STATES, isLegalTransition } from '../contracts/task.ts';
import type { TaskState } from '../contracts/task.ts';
import {
  handleApprovalPayloadHash,
  handleCreateApproval,
  handleDecide,
  handleTaskPayloadHash,
} from './approval-routes.ts';
import {
  cancelTask,
  costReport,
  databaseProbe,
  engageStop,
  healthReport,
  liveness,
  refuseRestart,
  releaseStop,
  statusReport,
} from './control.ts';
import { intake } from './intake.ts';
import { applyReport } from './report.ts';
import { ok, refuse } from './route-kit.ts';
import type { Route, RouteContext, RouteResponse } from './route-kit.ts';

export {
  PUBLIC_PATHS,
  UNRESOLVABLE_PAYLOAD_HASH,
  requiresSecret,
} from './route-kit.ts';
export type { Route, RouteContext, RouteResponse } from './route-kit.ts';

const INTAKE_STATUS: Readonly<Record<string, number>> = Object.freeze({
  invalid: 400,
  stopped: 503,
  budget_blocked: 402,
  failed: 500,
});

async function handleIntake(ctx: RouteContext): Promise<RouteResponse> {
  const outcome = await intake(ctx.services, ctx.body);
  if (outcome.kind !== 'accepted') {
    ctx.services.log({ level: 'warn', event: `intake_${outcome.kind}` });
    return refuse(INTAKE_STATUS[outcome.kind] ?? 500, outcome.reason, {
      ...(outcome.kind === 'failed' ? { dead_letter_id: outcome.dead_letter_id } : {}),
    });
  }
  ctx.services.log({
    level: 'info',
    event: outcome.duplicate ? 'intake_duplicate' : 'intake_accepted',
    detail: outcome.task_id,
  });
  return {
    status: outcome.duplicate ? 200 : 201,
    body: {
      task_id: outcome.task_id,
      state: outcome.state,
      requires_approval: outcome.requires_approval,
      duplicate: outcome.duplicate,
      approval_id: outcome.approval_id,
      // Contract 4: the raw one-time token, delivered exactly once, only here.
      ...(outcome.approval_token === null ? {} : { approval_token: outcome.approval_token }),
      budget: { decision: outcome.budget_decision, reason: outcome.budget_reason },
    },
  };
}

async function handleListTasks(ctx: RouteContext): Promise<RouteResponse> {
  const state = ctx.query.get('state');
  if (state === null) {
    return refuse(400, `state query parameter is required; one of: ${TASK_STATES.join(', ')}`);
  }
  if (!(TASK_STATES as readonly string[]).includes(state)) {
    return refuse(400, `unknown state; expected one of: ${TASK_STATES.join(', ')}`);
  }
  const tasks = await ctx.services.tasks.listByState(state as TaskState);
  return ok({ state, count: tasks.length, tasks });
}

async function handleGetTask(ctx: RouteContext): Promise<RouteResponse> {
  const task = await ctx.services.tasks.getTask(ctx.params.id ?? '');
  if (task === undefined) return refuse(404, 'task not found');
  return ok({ task });
}

/**
 * A worker claiming a queued task. The worker asks; THIS SERVICE performs the
 * transition, exactly as it does for a report — Contract 2 gives workers no write
 * access to task state at all. Entering `running` past the iteration cap
 * quarantines the task instead, which is core's rule, not this layer's.
 */
async function handleClaim(ctx: RouteContext): Promise<RouteResponse> {
  const taskId = ctx.params.id ?? '';
  const task = await ctx.services.tasks.getTask(taskId);
  if (task === undefined) return refuse(404, 'task not found');
  if (!isLegalTransition(task.state, 'running')) {
    return refuse(
      409,
      `illegal task transition "${task.state}" -> "running": not present in LEGAL_TRANSITIONS`,
      { state: task.state },
    );
  }
  const moved = await ctx.services.tasks.transition(taskId, 'running', {
    actor: `worker:${task.worker}`,
    reason: 'worker claimed the task',
    expectedFrom: task.state,
  });
  return ok({
    ok: true,
    task_id: taskId,
    from: moved.from,
    to: moved.to,
    quarantined: moved.quarantined,
    reason: moved.reason,
  });
}

const REPORT_STATUS: Readonly<Record<string, number>> = Object.freeze({
  invalid: 400,
  not_found: 404,
  refused: 409,
});

async function handleReport(ctx: RouteContext): Promise<RouteResponse> {
  const outcome = await applyReport(ctx.services, ctx.params.id ?? '', ctx.body);
  if (outcome.kind !== 'applied') {
    const reason = outcome.kind === 'not_found' ? 'task not found' : outcome.reason;
    ctx.services.log({ level: 'warn', event: `report_${outcome.kind}` });
    return refuse(REPORT_STATUS[outcome.kind] ?? 500, reason, {
      ...(outcome.kind === 'refused' ? { dead_letter_id: outcome.dead_letter_id } : {}),
    });
  }
  return ok({
    ok: true,
    task_id: outcome.task_id,
    from: outcome.from,
    to: outcome.to,
    transitioned: outcome.transitioned,
    quarantined: outcome.quarantined,
    cost: outcome.cost,
    approval_id: outcome.approval_id,
    ...(outcome.approval_token === null ? {} : { approval_token: outcome.approval_token }),
  });
}

export const ROUTES: readonly Route[] = Object.freeze([
  { method: 'POST', path: '/tasks', handler: handleIntake },
  { method: 'GET', path: '/tasks', handler: handleListTasks },
  { method: 'GET', path: '/tasks/:id', handler: handleGetTask },
  { method: 'GET', path: '/tasks/:id/payload-hash', handler: handleTaskPayloadHash },
  { method: 'POST', path: '/tasks/:id/claim', handler: handleClaim },
  { method: 'POST', path: '/tasks/:id/report', handler: handleReport },
  { method: 'POST', path: '/approvals', handler: handleCreateApproval },
  { method: 'POST', path: '/approvals/:id/decide', handler: handleDecide },
  { method: 'GET', path: '/approvals/:id/payload-hash', handler: handleApprovalPayloadHash },
  { method: 'GET', path: '/cost', handler: async (ctx) => ok(await costReport(ctx.services)) },
  { method: 'GET', path: '/status', handler: async (ctx) => ok(await statusReport(ctx.services)) },
  { method: 'GET', path: '/healthz', handler: async (ctx) => ok(await liveness(ctx.services)) },
  { method: 'GET', path: '/health', handler: async (ctx) => ok(await healthReport(ctx.services)) },
  {
    method: 'GET',
    path: '/internal/health/postgres',
    handler: async (ctx) => ok(await databaseProbe(ctx.services)),
  },
  { method: 'POST', path: '/control/stop', handler: async (ctx) => ok(await engageStop(ctx.services, ctx.body)) },
  { method: 'POST', path: '/control/resume', handler: async (ctx) => ok(await releaseStop(ctx.services, ctx.body)) },
  {
    method: 'POST',
    path: '/internal/intake/disable',
    handler: async (ctx) => ok(await engageStop(ctx.services, ctx.body)),
  },
  {
    method: 'POST',
    path: '/internal/intake/enable',
    handler: async (ctx) => ok(await releaseStop(ctx.services, ctx.body)),
  },
  { method: 'POST', path: '/internal/tasks/cancel', handler: async (ctx) => await cancelTask(ctx.services, ctx.body) },
  {
    method: 'POST',
    path: '/internal/components/restart',
    handler: (ctx) => ({ status: 501, body: refuseRestart(ctx.services, ctx.body) }),
  },
]);

export interface RouteMatch {
  readonly route: Route;
  readonly params: Readonly<Record<string, string>>;
}

/** Exact-segment matcher. No wildcards, no regex on user input, no path traversal. */
export function matchRoute(method: string, pathname: string): RouteMatch | null {
  const segments = pathname.split('/').filter((part) => part.length > 0);
  for (const route of ROUTES) {
    if (route.method !== method) continue;
    const pattern = route.path.split('/').filter((part) => part.length > 0);
    if (pattern.length !== segments.length) continue;
    const params: Record<string, string> = {};
    let matched = true;
    for (let i = 0; i < pattern.length; i += 1) {
      const expected = pattern[i] as string;
      const actual = segments[i] as string;
      if (expected.startsWith(':')) {
        params[expected.slice(1)] = decodeURIComponent(actual);
        continue;
      }
      if (expected !== actual) {
        matched = false;
        break;
      }
    }
    if (matched) return { route, params: Object.freeze(params) };
  }
  return null;
}
