/**
 * FROZEN CONTRACT — Gate 0. Owner: Agent 01 Chief Architect.
 * Any change requires a decision record in coordination/decisions/.
 */

export const TASK_STATES = [
  'received',
  'validated',
  'planned',
  'awaiting_approval',
  'queued',
  'running',
  'validating',
  'completed',
  'failed',
  'quarantined',
  'cancelled',
  'rolled_back',
] as const;

export type TaskState = (typeof TASK_STATES)[number];

/**
 * The ONLY legal transitions. Deterministic code owns this table.
 * LLMs may recommend a transition but never mutate state directly.
 */
export const LEGAL_TRANSITIONS: Readonly<Record<TaskState, readonly TaskState[]>> = Object.freeze({
  received: ['validated', 'failed', 'cancelled'],
  validated: ['planned', 'failed', 'cancelled'],
  planned: ['awaiting_approval', 'queued', 'failed', 'cancelled'],
  awaiting_approval: ['queued', 'cancelled', 'failed'],
  queued: ['running', 'cancelled', 'failed'],
  running: ['validating', 'failed', 'quarantined', 'cancelled'],
  validating: ['completed', 'failed', 'quarantined'],
  completed: ['rolled_back'],
  failed: ['quarantined', 'queued'],
  quarantined: ['cancelled', 'queued'],
  cancelled: [],
  rolled_back: [],
});

export const TERMINAL_STATES: readonly TaskState[] = Object.freeze(['cancelled', 'rolled_back']);

export const RISK_LEVELS = ['low', 'medium', 'high', 'critical'] as const;
export type RiskLevel = (typeof RISK_LEVELS)[number];

export const INTENTS = [
  'research',
  'content',
  'code',
  'email',
  'automate',
  'status',
  'admin',
  'unknown',
] as const;
export type Intent = (typeof INTENTS)[number];

export const WORKERS = ['hermes', 'opencode', 'n8n', 'reliability', 'none'] as const;
export type Worker = (typeof WORKERS)[number];

/** Intents whose risk floor forces an approval gate before execution. */
export const APPROVAL_REQUIRED_INTENTS: readonly Intent[] = Object.freeze(['email', 'automate']);

export interface TaskRecord {
  readonly id: string;
  readonly operator: string;
  readonly source: 'telegram' | 'n8n' | 'cron' | 'api';
  readonly project: string | null;
  readonly intent: Intent;
  readonly risk: RiskLevel;
  readonly worker: Worker;
  readonly model_alias: string | null;
  readonly real_model: string | null;
  readonly budget_usd: number;
  readonly spent_usd: number;
  readonly state: TaskState;
  readonly goal: string;
  readonly result: string | null;
  readonly failure: string | null;
  readonly iterations: number;
  readonly max_iterations: number;
  readonly created_at: string;
  readonly updated_at: string;
  readonly idempotency_key: string;
}

export function isLegalTransition(from: TaskState, to: TaskState): boolean {
  const allowed = LEGAL_TRANSITIONS[from];
  return allowed !== undefined && allowed.includes(to);
}
