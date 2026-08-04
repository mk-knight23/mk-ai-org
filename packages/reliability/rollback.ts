/**
 * Rollback. Owner: Team I (I6).
 *
 * HONEST BOUNDARY — read before trusting a rollback:
 *   Image rollback and config rollback are cheap and near-lossless: the previous
 *   pinned artefact is redeployed and only in-flight requests are affected.
 *   DATABASE rollback is NOT free. Restoring a backup discards every committed write
 *   made after that backup. That window is real data loss, so a database rollback
 *   requires an explicit operator acknowledgement of the loss window and is refused
 *   without one. `forward_fix` (roll the schema forward with a corrective migration)
 *   is the default because it loses nothing.
 */

import type { Clock } from './timing.ts';
import { createEvent, RELIABILITY_ACTORS } from './event.ts';
import type { EventEnvelope } from '../contracts/events.ts';

export const ROLLBACK_SCOPES = ['image', 'config', 'database'] as const;
export type RollbackScope = (typeof ROLLBACK_SCOPES)[number];

export const DATABASE_ROLLBACK_MODES = ['none', 'forward_fix', 'point_in_time_restore'] as const;
export type DatabaseRollbackMode = (typeof DATABASE_ROLLBACK_MODES)[number];

export const ROLLBACK_STATUSES = [
  'completed',
  'completed_unverified',
  'refused',
  'failed',
  'failed_verification',
] as const;
export type RollbackStatus = (typeof ROLLBACK_STATUSES)[number];

export interface DatabaseRollbackPlan {
  readonly mode: DatabaseRollbackMode;
  /** Backup identifier a point_in_time_restore would restore from. */
  readonly backup_ref: string | null;
  /** Epoch ms the backup was taken. Defines the start of the data-loss window. */
  readonly backup_taken_at_ms: number | null;
  /** Operator explicitly accepted losing writes made after backup_taken_at_ms. */
  readonly operator_acknowledged_data_loss: boolean;
}

export interface RollbackPlan {
  readonly reason: string;
  readonly scopes: readonly RollbackScope[];
  /** Pinned image reference to roll back to. Never a floating tag. */
  readonly target_image: string | null;
  readonly target_config_ref: string | null;
  readonly database: DatabaseRollbackPlan;
}

export interface DataLossAssessment {
  readonly lossy: boolean;
  readonly window_seconds: number;
  readonly acknowledgement_required: boolean;
  readonly statement: string;
}

/**
 * States, in plain language, what the rollback costs. Never claims a database
 * rollback is free.
 */
export function describeDataLossWindow(plan: RollbackPlan, nowMs: number): DataLossAssessment {
  const db = plan.database;
  if (!plan.scopes.includes('database') || db.mode === 'none') {
    return Object.freeze({
      lossy: false,
      window_seconds: 0,
      acknowledgement_required: false,
      statement:
        'Image/config rollback only. No committed database writes are discarded; in-flight requests may fail during the swap.',
    });
  }
  if (db.mode === 'forward_fix') {
    return Object.freeze({
      lossy: false,
      window_seconds: 0,
      acknowledgement_required: false,
      statement:
        'Database is rolled FORWARD with a corrective migration. No committed writes are discarded, but the corrective migration must itself be reviewed and tested.',
    });
  }
  const takenAt = db.backup_taken_at_ms;
  const windowSeconds = takenAt === null ? -1 : Math.max(0, Math.floor((nowMs - takenAt) / 1000));
  const windowText =
    takenAt === null
      ? 'UNKNOWN — no backup timestamp supplied, so the loss window cannot be bounded'
      : `${windowSeconds}s`;
  return Object.freeze({
    lossy: true,
    window_seconds: windowSeconds,
    acknowledgement_required: true,
    statement:
      `Point-in-time restore from "${db.backup_ref ?? 'UNKNOWN'}" DISCARDS every committed write made in the last ${windowText}. ` +
      'This is permanent data loss and requires explicit operator acknowledgement.',
  });
}

export interface RollbackDeps {
  readonly clock: Clock;
  readonly rollbackImage: (targetImage: string) => Promise<void>;
  readonly rollbackConfig: (targetConfigRef: string) => Promise<void>;
  readonly restoreDatabase: (backupRef: string) => Promise<void>;
  readonly applyForwardFix: () => Promise<void>;
  /** Post-rollback health verification. Resolves true only when healthy. */
  readonly verifyHealth: () => Promise<boolean>;
  readonly newId?: () => string;
}

export interface RollbackStep {
  readonly scope: RollbackScope;
  readonly ok: boolean;
  readonly detail: string;
}

export interface RollbackOutcome {
  readonly status: RollbackStatus;
  readonly steps: readonly RollbackStep[];
  readonly data_loss: DataLossAssessment;
  readonly verified_healthy: boolean;
  readonly reason: string;
  /** incident.opened when the rollback itself failed or could not be verified. */
  readonly event: EventEnvelope<unknown> | null;
}

function refuse(
  reason: string,
  loss: DataLossAssessment,
  steps: readonly RollbackStep[] = [],
): RollbackOutcome {
  return Object.freeze({
    status: 'refused' as RollbackStatus,
    steps: Object.freeze([...steps]),
    data_loss: loss,
    verified_healthy: false,
    reason,
    event: null,
  });
}

export async function executeRollback(
  plan: RollbackPlan,
  deps: RollbackDeps,
): Promise<RollbackOutcome> {
  const loss = describeDataLossWindow(plan, deps.clock());

  if (plan.scopes.length === 0) {
    return refuse('rollback plan has no scopes; nothing to do', loss);
  }
  if (loss.acknowledgement_required && !plan.database.operator_acknowledged_data_loss) {
    return refuse(
      `refusing database rollback without operator acknowledgement. ${loss.statement}`,
      loss,
    );
  }
  if (plan.database.mode === 'point_in_time_restore' && plan.database.backup_ref === null) {
    return refuse('refusing point_in_time_restore: no backup_ref supplied', loss);
  }
  if (plan.scopes.includes('image') && plan.target_image === null) {
    return refuse('refusing image rollback: no pinned target_image supplied', loss);
  }
  if (plan.scopes.includes('config') && plan.target_config_ref === null) {
    return refuse('refusing config rollback: no target_config_ref supplied', loss);
  }

  const steps: RollbackStep[] = [];
  for (const scope of plan.scopes) {
    try {
      if (scope === 'image') {
        await deps.rollbackImage(plan.target_image as string);
        steps.push(Object.freeze({ scope, ok: true, detail: `image rolled back to ${plan.target_image}` }));
      } else if (scope === 'config') {
        await deps.rollbackConfig(plan.target_config_ref as string);
        steps.push(
          Object.freeze({ scope, ok: true, detail: `config rolled back to ${plan.target_config_ref}` }),
        );
      } else if (plan.database.mode === 'forward_fix') {
        await deps.applyForwardFix();
        steps.push(Object.freeze({ scope, ok: true, detail: 'forward fix migration applied' }));
      } else if (plan.database.mode === 'point_in_time_restore') {
        await deps.restoreDatabase(plan.database.backup_ref as string);
        steps.push(
          Object.freeze({
            scope,
            ok: true,
            detail: `restored from ${plan.database.backup_ref}; ${loss.statement}`,
          }),
        );
      } else {
        steps.push(Object.freeze({ scope, ok: true, detail: 'database scope requested with mode "none"; skipped' }));
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      steps.push(Object.freeze({ scope, ok: false, detail: `failed: ${msg}` }));
      return Object.freeze({
        status: 'failed' as RollbackStatus,
        steps: Object.freeze([...steps]),
        data_loss: loss,
        verified_healthy: false,
        reason: `rollback aborted at scope "${scope}": ${msg}`,
        event: incident(plan, `rollback failed at scope "${scope}": ${msg}`, deps),
      });
    }
  }

  let healthy = false;
  let verifyDetail = '';
  try {
    healthy = await deps.verifyHealth();
    verifyDetail = healthy ? 'post-rollback health verified' : 'post-rollback health check reported unhealthy';
  } catch (error) {
    verifyDetail = `post-rollback health check threw: ${error instanceof Error ? error.message : String(error)}`;
  }

  if (!healthy) {
    return Object.freeze({
      status: 'failed_verification' as RollbackStatus,
      steps: Object.freeze([...steps]),
      data_loss: loss,
      verified_healthy: false,
      reason: `rollback steps applied but ${verifyDetail}; operator action required`,
      event: incident(plan, verifyDetail, deps),
    });
  }

  return Object.freeze({
    status: 'completed' as RollbackStatus,
    steps: Object.freeze([...steps]),
    data_loss: loss,
    verified_healthy: true,
    reason: `rollback completed and verified (${plan.scopes.join(', ')}). ${loss.statement}`,
    event: null,
  });
}

function incident(plan: RollbackPlan, detail: string, deps: RollbackDeps): EventEnvelope<unknown> {
  const ts = new Date(deps.clock()).toISOString();
  return createEvent(
    {
      type: 'incident.opened',
      idempotency_key: `incident.opened:rollback:${ts}`,
      task_id: null,
      actor: RELIABILITY_ACTORS.rollback,
      payload: { trigger: plan.reason, scopes: plan.scopes, detail },
    },
    deps,
  );
}
