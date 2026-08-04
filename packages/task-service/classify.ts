/**
 * Envelope validation and intake classification.
 *
 * Everything arriving over HTTP is untrusted, so every field is narrowed
 * explicitly and checked against the FROZEN enumerations in packages/contracts.
 * Nothing is coerced silently: an unrecognised intent is a validation failure,
 * not a quiet downgrade to 'unknown', because a downgrade would move a task off
 * its approval path without telling anyone.
 *
 * The worker / alias / risk-floor tables are NOT redefined here. They already
 * exist in packages/telegram/router-tables.ts and are imported, so the Telegram
 * path and the HTTP path cannot classify the same request differently.
 */

import type { ApprovalAction } from '../contracts/approval.ts';
import type { EventEnvelope } from '../contracts/events.ts';
import type { Intent, RiskLevel, TaskRecord, Worker } from '../contracts/task.ts';
import { APPROVAL_REQUIRED_INTENTS, INTENTS, RISK_LEVELS } from '../contracts/task.ts';
import { MODEL_ALIASES } from '../contracts/models.ts';
import type { ModelAlias } from '../contracts/models.ts';
import { canonicalHash } from '../core/canonical-json.ts';
import { INTENT_RISK_FLOOR, INTENT_ROUTING, maxRisk } from '../telegram/router-tables.ts';

/** Sources the tasks table accepts. Mirrors TaskRecord['source']. */
export const TASK_SOURCES: readonly string[] = Object.freeze(['telegram', 'n8n', 'cron', 'api']);

export const MAX_GOAL_LENGTH = 4_000;
export const MAX_IDEMPOTENCY_KEY_LENGTH = 200;

/**
 * Token estimate used for the pre-flight budget check when the caller supplies
 * none. Named rather than inline so the number is reviewable, and deliberately
 * generous: under-estimating here would let a task past the budget guard.
 */
export const INTAKE_ESTIMATE_TOKENS = Object.freeze({ input_tokens: 4_000, output_tokens: 2_000 });

/** Risk levels that make a task 'heavy' for budget purposes. */
export const HEAVY_RISK_LEVELS: readonly RiskLevel[] = Object.freeze(['high', 'critical']);

/**
 * Intent -> approval action. Matches automation/n8n/workflows/01-task-intake.json,
 * which asks for `email_new_recipient` for an email intent and `production_deploy`
 * for the automate intent. Both are members of ACTIONS_REQUIRING_APPROVAL.
 */
export const INTENT_APPROVAL_ACTION: Readonly<Record<string, ApprovalAction>> = Object.freeze({
  email: 'email_new_recipient',
  automate: 'production_deploy',
});

export interface TaskIntake {
  readonly goal: string;
  readonly intent: Intent;
  readonly risk: RiskLevel;
  readonly worker: Worker;
  readonly model_alias: ModelAlias | null;
  readonly project: string | null;
  readonly budget_usd: number;
  readonly max_iterations: number | null;
  readonly source: TaskRecord['source'];
  readonly input_tokens: number;
  readonly output_tokens: number;
}

export type Validation<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly reason: string };

function fail<T>(reason: string): Validation<T> {
  return { ok: false, reason };
}

function asRecord(value: unknown): Readonly<Record<string, unknown>> | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Readonly<Record<string, unknown>>;
}

function asNonEmptyString(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > max) return null;
  return trimmed;
}

function asNonNegativeNumber(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  return value;
}

function asPositiveInteger(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) return null;
  return value;
}

/**
 * Validates the frozen EventEnvelope wrapper. Type must be `task.received`:
 * accepting any other event type here would let an approval decision or a cost
 * record be replayed into the intake path.
 */
export function validateEnvelope(body: unknown): Validation<EventEnvelope<unknown>> {
  const root = asRecord(body);
  if (root === null) return fail('body must be a JSON object');
  if (root.type !== 'task.received') {
    return fail('envelope.type must be "task.received"');
  }
  const id = asNonEmptyString(root.id, MAX_IDEMPOTENCY_KEY_LENGTH);
  if (id === null) return fail('envelope.id must be a non-empty string');
  const key = asNonEmptyString(root.idempotency_key, MAX_IDEMPOTENCY_KEY_LENGTH);
  if (key === null) {
    return fail(
      `envelope.idempotency_key must be a non-empty string of at most ${MAX_IDEMPOTENCY_KEY_LENGTH} characters`,
    );
  }
  const actor = asNonEmptyString(root.actor, 200);
  if (actor === null) return fail('envelope.actor must be a non-empty string');
  const occurredAt = asNonEmptyString(root.occurred_at, 64);
  if (occurredAt === null || Number.isNaN(Date.parse(occurredAt))) {
    return fail('envelope.occurred_at must be an ISO-8601 timestamp');
  }
  if (asRecord(root.payload) === null) return fail('envelope.payload must be a JSON object');

  return {
    ok: true,
    value: Object.freeze({
      id,
      type: 'task.received',
      idempotency_key: key,
      task_id: typeof root.task_id === 'string' ? root.task_id : null,
      actor,
      occurred_at: occurredAt,
      payload: root.payload,
    }),
  };
}

/**
 * Validates the intake payload and fills in classification: worker, model alias,
 * budget and the risk floor for the intent. A caller may supply a HIGHER risk than
 * the floor but never a lower one — `maxRisk` makes the floor a floor.
 */
export function classifyIntake(payload: unknown): Validation<TaskIntake> {
  const record = asRecord(payload);
  if (record === null) return fail('payload must be a JSON object');

  const goal = asNonEmptyString(record.goal, MAX_GOAL_LENGTH);
  if (goal === null) {
    return fail(`payload.goal must be a non-empty string of at most ${MAX_GOAL_LENGTH} characters`);
  }

  const rawIntent = record.intent === undefined ? 'unknown' : record.intent;
  if (typeof rawIntent !== 'string' || !(INTENTS as readonly string[]).includes(rawIntent)) {
    return fail(`payload.intent must be one of: ${INTENTS.join(', ')}`);
  }
  const intent = rawIntent as Intent;

  const routing = INTENT_ROUTING[intent];
  const floor = INTENT_RISK_FLOOR[intent];

  let risk = floor;
  if (record.risk !== undefined) {
    if (typeof record.risk !== 'string' || !(RISK_LEVELS as readonly string[]).includes(record.risk)) {
      return fail(`payload.risk must be one of: ${RISK_LEVELS.join(', ')}`);
    }
    risk = maxRisk(floor, record.risk as RiskLevel);
  }

  let alias = routing.model_alias;
  if (record.model_alias !== undefined && record.model_alias !== null) {
    if (
      typeof record.model_alias !== 'string' ||
      !(MODEL_ALIASES as readonly string[]).includes(record.model_alias)
    ) {
      return fail(`payload.model_alias must be one of: ${MODEL_ALIASES.join(', ')}`);
    }
    alias = record.model_alias as ModelAlias;
  }

  const source = record.source === undefined ? 'api' : record.source;
  if (typeof source !== 'string' || !TASK_SOURCES.includes(source)) {
    return fail(`payload.source must be one of: ${TASK_SOURCES.join(', ')}`);
  }

  const budget = record.budget_usd === undefined ? routing.budget : asNonNegativeNumber(record.budget_usd);
  if (budget === null) return fail('payload.budget_usd must be a non-negative number');

  let maxIterations: number | null = null;
  if (record.max_iterations !== undefined) {
    maxIterations = asPositiveInteger(record.max_iterations);
    if (maxIterations === null) return fail('payload.max_iterations must be a positive integer');
  }

  const tokens = asRecord(record.estimated_tokens) ?? INTAKE_ESTIMATE_TOKENS;
  const inputTokens = asNonNegativeNumber(tokens.input_tokens ?? INTAKE_ESTIMATE_TOKENS.input_tokens);
  const outputTokens = asNonNegativeNumber(
    tokens.output_tokens ?? INTAKE_ESTIMATE_TOKENS.output_tokens,
  );
  if (inputTokens === null || outputTokens === null) {
    return fail('payload.estimated_tokens.input_tokens/output_tokens must be non-negative numbers');
  }

  const project = record.project === undefined || record.project === null
    ? null
    : asNonEmptyString(record.project, 200);
  if (record.project !== undefined && record.project !== null && project === null) {
    return fail('payload.project must be a non-empty string when present');
  }

  return {
    ok: true,
    value: Object.freeze({
      goal,
      intent,
      risk,
      worker: routing.worker,
      model_alias: alias,
      project,
      budget_usd: budget,
      max_iterations: maxIterations,
      source: source as TaskRecord['source'],
      input_tokens: Math.round(inputTokens),
      output_tokens: Math.round(outputTokens),
    }),
  };
}

export function requiresApproval(intent: Intent): boolean {
  return APPROVAL_REQUIRED_INTENTS.includes(intent);
}

export function approvalActionFor(intent: Intent): ApprovalAction | null {
  return INTENT_APPROVAL_ACTION[intent] ?? null;
}

export function isHeavy(risk: RiskLevel): boolean {
  return HEAVY_RISK_LEVELS.includes(risk);
}

/**
 * The payload an approval is bound to.
 *
 * Derived from the STORED task, never from the request that is asking, so the
 * hash checked at decision time is the hash of what would actually run. Changing
 * the goal, the intent, the risk, the worker or the alias changes the hash and
 * invalidates the approval — that is the payload-swap defence from Contract 4.
 */
export function approvalPayloadFor(task: TaskRecord): Readonly<Record<string, unknown>> {
  return Object.freeze({
    task_id: task.id,
    intent: task.intent,
    risk: task.risk,
    worker: task.worker,
    model_alias: task.model_alias,
    goal: task.goal,
  });
}

export function approvalPayloadHashFor(task: TaskRecord): string {
  return canonicalHash(approvalPayloadFor(task));
}
