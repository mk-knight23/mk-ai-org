/**
 * FROZEN CONTRACT — Gate 0. Event envelope shared by Telegram, n8n, workers.
 * Owner: Agent 01 Chief Architect.
 */

export const EVENT_TYPES = [
  'task.received',
  'task.state_changed',
  'task.result',
  'approval.requested',
  'approval.decided',
  'model.call',
  'cost.recorded',
  'health.check',
  'incident.opened',
  'incident.closed',
  'backup.completed',
  'restore.tested',
  'emergency.stop',
  'emergency.resume',
  'policy.violation',
] as const;
export type EventType = (typeof EVENT_TYPES)[number];

export interface EventEnvelope<T = unknown> {
  readonly id: string;
  readonly type: EventType;
  /** Stable key derived from the source event. Replaying the same key must be a no-op. */
  readonly idempotency_key: string;
  readonly task_id: string | null;
  readonly actor: string;
  readonly occurred_at: string;
  readonly payload: T;
}

/** Audit rows are append-only. No UPDATE or DELETE is permitted by the app role. */
export interface AuditRecord {
  readonly id: string;
  readonly event_id: string;
  readonly type: EventType;
  readonly task_id: string | null;
  readonly actor: string;
  readonly summary: string;
  readonly created_at: string;
}
