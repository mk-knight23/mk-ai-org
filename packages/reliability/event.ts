/**
 * EventEnvelope construction for reliability emissions. Owner: Team I.
 *
 * Reliability never writes to the audit table directly — it returns envelopes for
 * the caller (core / task-service) to persist and publish. That keeps this package
 * free of transport concerns and keeps the audit path single-owner.
 */

import { randomUUID } from 'node:crypto';
import type { EventEnvelope, EventType } from '../contracts/events.ts';
import type { Clock } from './timing.ts';

export interface EventDeps {
  readonly clock: Clock;
  /** Injected so tests get stable ids. Defaults to randomUUID. */
  readonly newId?: () => string;
}

export interface EventInput<T> {
  readonly type: EventType;
  readonly idempotency_key: string;
  readonly task_id: string | null;
  readonly actor: string;
  readonly payload: T;
}

export function createEvent<T>(input: EventInput<T>, deps: EventDeps): EventEnvelope<T> {
  const newId = deps.newId ?? randomUUID;
  return Object.freeze({
    id: newId(),
    type: input.type,
    idempotency_key: input.idempotency_key,
    task_id: input.task_id,
    actor: input.actor,
    occurred_at: new Date(deps.clock()).toISOString(),
    payload: input.payload,
  });
}

/** Reliability actor ids used in emitted events. */
export const RELIABILITY_ACTORS = Object.freeze({
  health: 'reliability.health',
  supervisor: 'reliability.supervisor',
  budget: 'reliability.budget-guard',
  emergency: 'reliability.emergency-stop',
  update: 'reliability.update-pipeline',
  rollback: 'reliability.rollback',
  backup: 'reliability.backup-verify',
  dead_letter: 'reliability.dead-letter',
});
