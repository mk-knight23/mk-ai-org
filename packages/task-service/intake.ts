/**
 * Contract 1 — task intake.
 *
 * The order below is the order the contract specifies, and it is not an
 * implementation detail:
 *
 *   validate envelope -> check emergency stop -> check budget -> classify
 *   -> create the task (idempotent) -> create an approval if required -> enqueue
 *
 * Consequence worth stating out loud: because the stop and budget checks come
 * BEFORE the idempotency lookup, replaying an already-accepted envelope while the
 * system is stopped is refused rather than acknowledged. That is the specified
 * order, and refusing is the safe direction — the caller learns the system is
 * stopped instead of receiving a success for work that will not move.
 *
 * ON THE RAW APPROVAL TOKEN: Contract 4 requires `requestApproval` to return the
 * raw one-time token EXACTLY ONCE, and only sha256(token) is ever stored — so if
 * the creating response does not carry it, the approval can never be decided by
 * anyone and the whole gate is dead weight. It is therefore returned by the two
 * approval-CREATING responses and nowhere else: never logged, never re-derivable,
 * never present in any read route. Every other response in this service is free of
 * secrets, environment values and tokens without exception.
 */

import type { EventEnvelope } from '../contracts/events.ts';
import type { TaskRecord, TaskState } from '../contracts/task.ts';
import { APPROVAL_TTL_SECONDS } from '../contracts/approval.ts';
import { admitIntake, isStopped } from '../reliability/index.ts';
import { adjudicate, readBudgetState } from './budget.ts';
import {
  approvalActionFor,
  approvalPayloadFor,
  classifyIntake,
  requiresApproval,
  validateEnvelope,
} from './classify.ts';
import type { TaskIntake } from './classify.ts';
import type { Services } from './wiring.ts';

export interface AcceptedIntake {
  readonly kind: 'accepted';
  readonly task_id: string;
  readonly state: TaskState;
  readonly requires_approval: boolean;
  readonly approval_id: string | null;
  /** The one-time token, present only when this call created the approval. */
  readonly approval_token: string | null;
  /** True when this envelope had already been accepted; no new task was created. */
  readonly duplicate: boolean;
  readonly budget_decision: string;
  readonly budget_reason: string;
}

export type IntakeOutcome =
  | AcceptedIntake
  | { readonly kind: 'invalid'; readonly reason: string }
  | { readonly kind: 'stopped'; readonly reason: string }
  | { readonly kind: 'budget_blocked'; readonly reason: string }
  | { readonly kind: 'failed'; readonly reason: string; readonly dead_letter_id: string | null };

function duplicateOutcome(task: TaskRecord, budget: { decision: string; reason: string }): AcceptedIntake {
  return {
    kind: 'accepted',
    task_id: task.id,
    state: task.state,
    requires_approval: requiresApproval(task.intent),
    approval_id: null,
    approval_token: null,
    duplicate: true,
    budget_decision: budget.decision,
    budget_reason: budget.reason,
  };
}

interface EnqueueResult {
  readonly state: TaskState;
  readonly approvalId: string | null;
  readonly approvalToken: string | null;
}

/**
 * Creates the approval (when the intent demands one) and walks the task to its
 * queued state. One transaction: a failure anywhere leaves the task in `received`
 * with nothing half-applied, rather than queued without its approval gate.
 */
async function createApprovalAndEnqueue(
  services: Services,
  task: TaskRecord,
  intake: TaskIntake,
  actor: string,
): Promise<EnqueueResult> {
  return await services.client.transaction(async () => {
    await services.tasks.transition(task.id, 'validated', {
      actor,
      reason: 'envelope validated and classified',
      expectedFrom: 'received',
    });
    await services.tasks.transition(task.id, 'planned', {
      actor,
      reason: `classified intent=${intake.intent} risk=${intake.risk} worker=${intake.worker}`,
      expectedFrom: 'validated',
    });

    if (!requiresApproval(intake.intent)) {
      const queued = await services.tasks.transition(task.id, 'queued', {
        actor,
        reason: 'enqueued for worker dispatch',
        expectedFrom: 'planned',
      });
      return { state: queued.task.state, approvalId: null, approvalToken: null };
    }

    const action = approvalActionFor(intake.intent);
    if (action === null) {
      throw new Error(`intent ${intake.intent} requires approval but maps to no approval action`);
    }

    const requested = await services.approvals.requestApproval({
      taskId: task.id,
      action,
      description: intake.goal,
      payload: approvalPayloadFor(task),
      requestedBy: actor,
      ttlSeconds: APPROVAL_TTL_SECONDS,
    });

    const parked = await services.tasks.transition(task.id, 'awaiting_approval', {
      actor,
      reason: `approval ${requested.approval.id} required for ${action}`,
      expectedFrom: 'planned',
    });

    return {
      state: parked.task.state,
      approvalId: requested.approval.id,
      approvalToken: requested.token,
    };
  });
}

/** Runs the whole intake pipeline for one request body. Never throws. */
export async function intake(services: Services, body: unknown): Promise<IntakeOutcome> {
  const envelope = validateEnvelope(body);
  if (!envelope.ok) return { kind: 'invalid', reason: envelope.reason };

  const classified = classifyIntake(envelope.value.payload);
  if (!classified.ok) return { kind: 'invalid', reason: classified.reason };
  const intake_ = classified.value;

  const admission = await admitIntake(services.client, {
    read_only: false,
    description: `await task intake (${intake_.intent})`,
  });
  if (!admission.admitted) return { kind: 'stopped', reason: admission.reason };

  const state = await readBudgetState(services.client, services.clock, await isStopped(services.client));
  const verdict = adjudicate(state, {
    alias: intake_.model_alias,
    risk: intake_.risk,
    input_tokens: intake_.input_tokens,
    output_tokens: intake_.output_tokens,
    premium_enabled: services.config.premiumEnabled,
  });
  if (verdict.decision === 'block') return { kind: 'budget_blocked', reason: verdict.reason };

  const existing = await services.tasks.findByIdempotencyKey(envelope.value.idempotency_key);
  if (existing !== undefined) {
    return duplicateOutcome(existing, { decision: verdict.decision, reason: verdict.reason });
  }

  try {
    const task = await services.tasks.createTask({
      operator: envelope.value.actor,
      source: intake_.source,
      intent: intake_.intent,
      risk: intake_.risk,
      goal: intake_.goal,
      idempotency_key: envelope.value.idempotency_key,
      project: intake_.project,
      worker: intake_.worker,
      model_alias: intake_.model_alias,
      budget_usd: intake_.budget_usd,
      ...(intake_.max_iterations === null ? {} : { max_iterations: intake_.max_iterations }),
    });

    // Lost the race with a concurrent identical envelope: the winner already
    // enqueued it, so report the existing task rather than transitioning twice.
    if (task.state !== 'received') {
      return duplicateOutcome(task, { decision: verdict.decision, reason: verdict.reason });
    }

    const enqueued = await createApprovalAndEnqueue(services, task, intake_, envelope.value.actor);

    return {
      kind: 'accepted',
      task_id: task.id,
      state: enqueued.state,
      requires_approval: requiresApproval(intake_.intent),
      approval_id: enqueued.approvalId,
      approval_token: enqueued.approvalToken,
      duplicate: false,
      budget_decision: verdict.decision,
      budget_reason: verdict.reason,
    };
  } catch (error: unknown) {
    return { kind: 'failed', reason: describe(error), dead_letter_id: await deadLetter(services, envelope.value, error) };
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : 'non_error_throw';
}

/**
 * Nothing is silently dropped: an internal intake failure is quarantined with its
 * payload so it can be replayed deliberately. A failure to dead-letter is itself
 * reported rather than masked.
 */
async function deadLetter(
  services: Services,
  envelope: EventEnvelope<unknown>,
  error: unknown,
): Promise<string | null> {
  try {
    const row = await services.deadLetters.quarantine({
      event: {
        id: envelope.id,
        type: 'task.received',
        task_id: envelope.task_id,
        payload: envelope.payload,
      },
      failureReason: describe(error),
      attempts: 1,
    });
    return row.id;
  } catch (nested: unknown) {
    services.log({ level: 'error', event: 'dead_letter_failed', detail: describe(nested) });
    return null;
  }
}
