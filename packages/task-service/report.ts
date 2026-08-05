/**
 * Contract 2 — a worker reporting an outcome.
 *
 * The rules this file exists to enforce:
 *
 *  - THE WORKER NEVER TRANSITIONS THE TASK. It reports; this service decides. A
 *    worker claiming `success` moves the task to `validating`, not to `completed`,
 *    because "the router validates first". Completion is a separate, later
 *    decision made by this service.
 *  - THE WORKER NEVER WRITES THE LEDGER. This service prices the call itself from
 *    the reported model id and token counts and writes the row. A dollar figure
 *    supplied by a worker is recorded as a CLAIM for comparison and is never the
 *    number that lands in cost_ledger.
 *  - An unpriceable model refuses the whole report. There is no averaged rate and
 *    no sibling model's price; see packages/gateway/cost-estimator.ts. The refused
 *    report is dead-lettered, so nothing is dropped.
 *  - The cost row and the transition are ONE transaction, so tasks.spent_usd can
 *    never disagree with the ledger.
 */

import { isLegalTransition } from '../contracts/task.ts';
import type { TaskState } from '../contracts/task.ts';
import { APPROVAL_TTL_SECONDS } from '../contracts/approval.ts';
import { estimateCostUsd } from '../gateway/cost-estimator.ts';
import { findModel } from '../gateway/provider-registry.ts';
import { approvalPayloadFor } from './classify.ts';
import type { Services } from './wiring.ts';

export const WORKER_OUTCOMES: readonly string[] = Object.freeze([
  'success',
  'failure',
  'needs_approval',
]);

/**
 * Outcome -> the state THIS SERVICE will move the task to. `success` deliberately
 * maps to `validating`: a worker's claim of success is an input to validation, not
 * a completion. `needs_approval` maps to null — LEGAL_TRANSITIONS has no
 * running -> awaiting_approval edge, so the task stays where it is while the
 * operator decides, and the approval is what blocks execution.
 */
export const OUTCOME_TARGET: Readonly<Record<string, TaskState | null>> = Object.freeze({
  success: 'validating',
  failure: 'failed',
  needs_approval: null,
});

/** Approval action used when a worker asks for a gate mid-run. */
export const WORKER_APPROVAL_ACTION = 'production_deploy';

export interface CostApplied {
  readonly ledger_id: string;
  readonly usd: number;
  readonly provider: string;
  readonly real_model: string;
  readonly claimed_usd: number | null;
  readonly spent_usd: number;
}

export type ReportOutcome =
  | {
      readonly kind: 'applied';
      readonly task_id: string;
      readonly from: TaskState;
      readonly to: TaskState;
      readonly transitioned: boolean;
      readonly quarantined: boolean;
      readonly cost: CostApplied | null;
      readonly approval_id: string | null;
      readonly approval_token: string | null;
    }
  | { readonly kind: 'invalid'; readonly reason: string }
  | { readonly kind: 'not_found' }
  | { readonly kind: 'refused'; readonly reason: string; readonly dead_letter_id: string | null };

interface ParsedReport {
  readonly outcome: string;
  readonly result: string | null;
  readonly failure: string | null;
  readonly tokens_in: number;
  readonly tokens_out: number;
  readonly real_model: string | null;
  readonly claimed_usd: number | null;
}

function asRecord(value: unknown): Readonly<Record<string, unknown>> | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Readonly<Record<string, unknown>>;
}

function asCount(value: unknown): number | null {
  if (value === undefined) return 0;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) return null;
  return value;
}

function parse(body: unknown): { readonly ok: true; readonly value: ParsedReport } | { readonly ok: false; readonly reason: string } {
  const record = asRecord(body);
  if (record === null) return { ok: false, reason: 'body must be a JSON object' };

  const outcome = record.outcome;
  if (typeof outcome !== 'string' || !WORKER_OUTCOMES.includes(outcome)) {
    return { ok: false, reason: `outcome must be one of: ${WORKER_OUTCOMES.join(', ')}` };
  }
  const tokensIn = asCount(record.tokens_in);
  const tokensOut = asCount(record.tokens_out);
  if (tokensIn === null || tokensOut === null) {
    return { ok: false, reason: 'tokens_in and tokens_out must be non-negative integers' };
  }
  if (record.real_model !== undefined && typeof record.real_model !== 'string') {
    return { ok: false, reason: 'real_model must be a string when present' };
  }
  if (
    record.usd !== undefined &&
    (typeof record.usd !== 'number' || !Number.isFinite(record.usd) || record.usd < 0)
  ) {
    return { ok: false, reason: 'usd must be a non-negative number when present' };
  }
  const result = typeof record.result === 'string' ? record.result.slice(0, 8_000) : null;

  return {
    ok: true,
    value: {
      outcome,
      result,
      failure: typeof record.failure === 'string' ? record.failure.slice(0, 2_000) : null,
      tokens_in: tokensIn,
      tokens_out: tokensOut,
      real_model: typeof record.real_model === 'string' && record.real_model.length > 0
        ? record.real_model
        : null,
      claimed_usd: typeof record.usd === 'number' ? record.usd : null,
    },
  };
}

interface PricedCall {
  readonly usd: number;
  readonly provider: string;
  readonly real_model: string;
}

type Pricing =
  | { readonly ok: true; readonly priced: PricedCall | null }
  | { readonly ok: false; readonly reason: string };

/** Prices the reported call from the registry. Refuses rather than guessing. */
function price(report: ParsedReport): Pricing {
  const noUsage = report.tokens_in === 0 && report.tokens_out === 0 && report.claimed_usd === null;
  if (report.real_model === null) {
    if (noUsage) return { ok: true, priced: null };
    return {
      ok: false,
      reason: 'real_model is required to price a reported model call; refusing to record cost against an unknown model',
    };
  }

  const model = findModel(report.real_model);
  if (model === undefined) {
    return {
      ok: false,
      reason: `real_model is not in the provider registry, so neither its price nor its provider can be established; refusing to invent either`,
    };
  }

  const estimate = estimateCostUsd(report.real_model, {
    input_tokens: report.tokens_in,
    output_tokens: report.tokens_out,
  });
  if (estimate.status === 'unpriceable' || estimate.usd === null) {
    return { ok: false, reason: `cannot record cost: ${estimate.reason}` };
  }

  return { ok: true, priced: { usd: estimate.usd, provider: model.provider, real_model: report.real_model } };
}

function describe(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : 'non_error_throw';
}

async function quarantine(services: Services, taskId: string, reason: string): Promise<string | null> {
  try {
    return (await services.deadLetters.quarantine({
      event: { id: services.ids.next(), type: 'task.result', task_id: taskId, payload: { reason } },
      failureReason: reason,
      attempts: 1,
    })).id;
  } catch (error: unknown) {
    services.log({ level: 'error', event: 'dead_letter_failed', detail: describe(error) });
    return null;
  }
}

/** Applies one worker report. Never throws. */
export async function applyReport(services: Services, taskId: string, body: unknown): Promise<ReportOutcome> {
  const parsed = parse(body);
  if (!parsed.ok) return { kind: 'invalid', reason: parsed.reason };
  const report = parsed.value;

  const task = await services.tasks.getTask(taskId);
  if (task === undefined) return { kind: 'not_found' };

  const pricing = price(report);
  if (!pricing.ok) {
    return {
      kind: 'refused',
      reason: pricing.reason,
      dead_letter_id: await quarantine(services, taskId, pricing.reason),
    };
  }

  const target = OUTCOME_TARGET[report.outcome] ?? null;
  if (target !== null && !isLegalTransition(task.state, target)) {
    const reason = `illegal task transition "${task.state}" -> "${target}": not present in LEGAL_TRANSITIONS`;
    return { kind: 'refused', reason, dead_letter_id: await quarantine(services, taskId, reason) };
  }

  try {
    return await services.client.transaction(async (): Promise<ReportOutcome> => {
      let cost: CostApplied | null = null;
      if (pricing.priced !== null) {
        const recorded = await services.tasks.recordCost(taskId, {
          alias: task.model_alias ?? 'unrouted',
          real_model: pricing.priced.real_model,
          provider: pricing.priced.provider,
          tokens_in: report.tokens_in,
          tokens_out: report.tokens_out,
          usd: pricing.priced.usd,
        });
        cost = {
          ledger_id: recorded.ledger_id,
          usd: pricing.priced.usd,
          provider: pricing.priced.provider,
          real_model: pricing.priced.real_model,
          claimed_usd: report.claimed_usd,
          spent_usd: recorded.spent_usd,
        };
      }

      if (target === null) {
        const requested = await services.approvals.requestApproval({
          taskId,
          action: WORKER_APPROVAL_ACTION,
          description: report.result ?? `worker requested approval to continue task ${taskId}`,
          payload: approvalPayloadFor(task),
          requestedBy: `worker:${task.worker}`,
          ttlSeconds: APPROVAL_TTL_SECONDS,
        });
        return {
          kind: 'applied',
          task_id: taskId,
          from: task.state,
          to: task.state,
          transitioned: false,
          quarantined: false,
          cost,
          approval_id: requested.approval.id,
          approval_token: requested.token,
        };
      }

      const moved = await services.tasks.transition(taskId, target, {
        actor: `worker:${task.worker}`,
        reason: `worker reported ${report.outcome}`,
        expectedFrom: task.state,
        result: report.result,
        failure: report.failure ?? (report.outcome === 'failure' ? report.result : null),
      });

      return {
        kind: 'applied',
        task_id: taskId,
        from: moved.from,
        to: moved.to,
        transitioned: true,
        quarantined: moved.quarantined,
        cost,
        approval_id: null,
        approval_token: null,
      };
    });
  } catch (error: unknown) {
    const reason = describe(error);
    return { kind: 'refused', reason, dead_letter_id: await quarantine(services, taskId, reason) };
  }
}
