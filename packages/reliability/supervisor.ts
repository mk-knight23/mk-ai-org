/**
 * Component recovery supervisor. Owner: Team I (I1 monitoring / recovery).
 *
 * When a component check reports critical, the supervisor attempts a BOUNDED number
 * of restarts with backoff, then stops trying and escalates by opening an incident.
 * Unbounded restart loops are the classic way a small outage becomes an expensive
 * outage, so the attempt cap is a hard constant, not a suggestion.
 *
 * The restart itself is an injected effect. This package never shells out to a
 * container runtime — Team B owns those scripts; this owns when they may be called.
 */

import type { EventEnvelope } from '../contracts/events.ts';
import { createEvent, RELIABILITY_ACTORS } from './event.ts';
import type { RetryConfig, RetryDeps } from './retry.ts';
import { runWithRetry } from './retry.ts';
import type { ComponentName } from './health.ts';

/** Restart attempts per recovery episode before escalation. */
export const MAX_RESTART_ATTEMPTS = 3;

export const RESTART_RETRY_CONFIG: RetryConfig = Object.freeze({
  max_attempts: MAX_RESTART_ATTEMPTS,
  base_delay_ms: 2_000,
  max_delay_ms: 30_000,
  backoff_factor: 3,
  jitter_ratio: 0.2,
  total_deadline_ms: 120_000,
});

export const RECOVERY_OUTCOMES = ['recovered', 'escalated', 'skipped'] as const;
export type RecoveryOutcomeKind = (typeof RECOVERY_OUTCOMES)[number];

export interface RecoveryDeps extends RetryDeps {
  /** Restarts the component. Must reject when the restart fails. */
  readonly restart: (component: ComponentName, attempt: number) => Promise<void>;
  /** Post-restart probe. Resolves true only when the component is healthy again. */
  readonly probe: (component: ComponentName) => Promise<boolean>;
  readonly newId?: () => string;
}

export interface RecoveryOutcome {
  readonly component: ComponentName;
  readonly kind: RecoveryOutcomeKind;
  readonly attempts: number;
  readonly delays: readonly number[];
  readonly reason: string;
  /** incident.opened on escalation, incident.closed on recovery after a restart. */
  readonly event: EventEnvelope<unknown> | null;
}

class RestartFailedError extends Error {
  readonly failure_class = 'retryable';
  constructor(message: string) {
    super(message);
    this.name = 'RestartFailedError';
  }
}

/**
 * Attempts bounded recovery of one component.
 * `alreadyHealthy` short-circuits so a healthy component is never restarted.
 */
export async function recoverComponent(
  component: ComponentName,
  input: { readonly alreadyHealthy: boolean; readonly detail: string },
  deps: RecoveryDeps,
): Promise<RecoveryOutcome> {
  if (input.alreadyHealthy) {
    return Object.freeze({
      component,
      kind: 'skipped' as RecoveryOutcomeKind,
      attempts: 0,
      delays: Object.freeze([]) as readonly number[],
      reason: `${component} is healthy; no restart attempted`,
      event: null,
    });
  }

  const outcome = await runWithRetry(
    async (attempt: number) => {
      await deps.restart(component, attempt);
      const healthy = await deps.probe(component);
      if (!healthy) {
        throw new RestartFailedError(
          `${component} still unhealthy after restart attempt ${attempt}`,
        );
      }
      return attempt;
    },
    RESTART_RETRY_CONFIG,
    deps,
  );

  if (outcome.ok) {
    const event = createEvent(
      {
        type: 'incident.closed',
        idempotency_key: `incident.closed:${component}:${new Date(deps.clock()).toISOString()}`,
        task_id: null,
        actor: RELIABILITY_ACTORS.supervisor,
        payload: {
          component,
          restart_attempts: outcome.attempts,
          trigger: input.detail,
          resolution: 'component recovered after bounded restart',
        },
      },
      deps,
    );
    return Object.freeze({
      component,
      kind: 'recovered' as RecoveryOutcomeKind,
      attempts: outcome.attempts,
      delays: outcome.delays,
      reason: `${component} recovered after ${outcome.attempts} restart attempt(s)`,
      event,
    });
  }

  const reason =
    `${component} not recovered after ${outcome.attempts} restart attempt(s) ` +
    `(cap ${MAX_RESTART_ATTEMPTS}, stop reason "${outcome.stop_reason}"); escalating to operator`;

  const event = createEvent(
    {
      type: 'incident.opened',
      idempotency_key: `incident.opened:${component}:${new Date(deps.clock()).toISOString()}`,
      task_id: null,
      actor: RELIABILITY_ACTORS.supervisor,
      payload: {
        component,
        restart_attempts: outcome.attempts,
        restart_cap: MAX_RESTART_ATTEMPTS,
        stop_reason: outcome.stop_reason,
        trigger: input.detail,
        escalation: 'operator action required; automatic restarts exhausted',
      },
    },
    deps,
  );

  return Object.freeze({
    component,
    kind: 'escalated' as RecoveryOutcomeKind,
    attempts: outcome.attempts,
    delays: outcome.delays,
    reason,
    event,
  });
}
