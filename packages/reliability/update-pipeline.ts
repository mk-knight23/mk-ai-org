/**
 * Self-upgrade pipeline as deterministic state machine. Owner: Team I (I5).
 *
 * detect -> read notes -> snapshot -> deploy staging -> {smoke,security,compat} in
 * parallel -> compare -> OPERATOR PROMOTION -> deploy production -> monitor ->
 * auto-rollback if unhealthy.
 *
 * Two non-negotiables:
 *  1. PINNED VERSIONS ONLY. A proposal targeting a floating tag (latest, main,
 *     nightly, ...) is rejected before any snapshot or deploy is attempted, because
 *     a floating tag makes the rollback target unknowable.
 *  2. Production deploy requires an explicit operator promotion. Passing staging
 *     checks is necessary, never sufficient.
 */

import type { Clock } from './timing.ts';
import type { RollbackPlan, RollbackOutcome } from './rollback.ts';

export const UPDATE_STAGES = [
  'detected',
  'rejected',
  'notes_read',
  'snapshotted',
  'staging_deployed',
  'checks_run',
  'compared',
  'awaiting_promotion',
  'promotion_denied',
  'production_deployed',
  'monitored',
  'rolled_back',
  'completed',
] as const;
export type UpdateStage = (typeof UPDATE_STAGES)[number];

export const CHECK_KINDS = ['smoke', 'security', 'compatibility'] as const;
export type CheckKind = (typeof CHECK_KINDS)[number];

/** Tags that move under you. Never deployable. */
export const FLOATING_TAGS: readonly string[] = Object.freeze([
  'latest',
  'main',
  'master',
  'edge',
  'nightly',
  'stable',
  'dev',
  'develop',
  'head',
  'rolling',
  'current',
]);

export interface UpdateProposal {
  readonly component: string;
  /** Current pinned version in production. */
  readonly from_version: string;
  /** Proposed version. Must be pinned. */
  readonly to_version: string;
  readonly image_ref: string;
  readonly release_notes_url: string | null;
}

/**
 * A version is pinned when it is a concrete immutable reference: a digest, or a
 * numeric/semver-shaped tag. Floating tags and empty values are rejected.
 */
export function isPinnedVersion(version: string): boolean {
  const v = version.trim().toLowerCase();
  if (v.length === 0) return false;
  const bare = v.startsWith('v') ? v.slice(1) : v;
  if (FLOATING_TAGS.includes(v) || FLOATING_TAGS.includes(bare)) return false;
  // Content-addressed digest, e.g. sha256:abcd...
  if (/^sha256:[0-9a-f]{16,}$/.test(v)) return true;
  // Semver-shaped: 1, 1.2, 1.2.3, 1.2.3-rc.1
  return /^[0-9]+(\.[0-9]+){0,2}(-[0-9a-z.]+)?$/.test(bare);
}

/** True when an image reference itself carries a floating tag. */
export function imageRefIsPinned(imageRef: string): boolean {
  const ref = imageRef.trim().toLowerCase();
  if (ref.length === 0) return false;
  if (ref.includes('@sha256:')) return true;
  const lastColon = ref.lastIndexOf(':');
  const lastSlash = ref.lastIndexOf('/');
  if (lastColon <= lastSlash) return false; // no tag at all == implicitly :latest
  return isPinnedVersion(ref.slice(lastColon + 1));
}

export interface CheckResult {
  readonly kind: CheckKind;
  readonly passed: boolean;
  readonly detail: string;
}

export interface PromotionDecision {
  readonly approved: boolean;
  readonly decided_by: string;
  readonly reason: string;
}

export interface MonitorVerdict {
  readonly healthy: boolean;
  readonly detail: string;
}

export interface SnapshotRef {
  readonly id: string;
  readonly image_ref: string;
  readonly config_ref: string;
  readonly taken_at_ms: number;
}

export interface UpdateDeps {
  readonly clock: Clock;
  readonly readReleaseNotes: (p: UpdateProposal) => Promise<string>;
  readonly snapshot: (p: UpdateProposal) => Promise<SnapshotRef>;
  readonly deployStaging: (p: UpdateProposal) => Promise<void>;
  readonly runCheck: (kind: CheckKind, p: UpdateProposal) => Promise<CheckResult>;
  readonly requestPromotion: (ctx: {
    readonly proposal: UpdateProposal;
    readonly checks: readonly CheckResult[];
    readonly release_notes: string;
  }) => Promise<PromotionDecision>;
  readonly deployProduction: (p: UpdateProposal) => Promise<void>;
  readonly monitor: (p: UpdateProposal) => Promise<MonitorVerdict>;
  readonly rollback: (plan: RollbackPlan) => Promise<RollbackOutcome>;
}

export interface StageRecord {
  readonly stage: UpdateStage;
  readonly at_ms: number;
  readonly detail: string;
}

export interface UpdateRun {
  readonly ok: boolean;
  readonly final_stage: UpdateStage;
  readonly stages: readonly StageRecord[];
  readonly checks: readonly CheckResult[];
  readonly snapshot: SnapshotRef | null;
  readonly rolled_back: boolean;
  readonly rollback: RollbackOutcome | null;
  readonly reason: string;
}

function finish(
  stages: readonly StageRecord[],
  finalStage: UpdateStage,
  ok: boolean,
  reason: string,
  extra: {
    readonly checks?: readonly CheckResult[];
    readonly snapshot?: SnapshotRef | null;
    readonly rollback?: RollbackOutcome | null;
  } = {},
): UpdateRun {
  return Object.freeze({
    ok,
    final_stage: finalStage,
    stages: Object.freeze([...stages]),
    checks: Object.freeze([...(extra.checks ?? [])]),
    snapshot: extra.snapshot ?? null,
    rolled_back: extra.rollback !== null && extra.rollback !== undefined,
    rollback: extra.rollback ?? null,
    reason,
  });
}

/**
 * Pre-flight validation, separated so callers (and tests) can reject a proposal
 * without touching any effect.
 */
export function validateProposal(p: UpdateProposal): { readonly ok: boolean; readonly reason: string } {
  if (!isPinnedVersion(p.to_version)) {
    return {
      ok: false,
      reason: `rejected: to_version "${p.to_version}" is not a pinned version; floating tags make the rollback target unknowable`,
    };
  }
  if (!imageRefIsPinned(p.image_ref)) {
    return {
      ok: false,
      reason: `rejected: image_ref "${p.image_ref}" is not pinned to a digest or immutable tag`,
    };
  }
  if (p.to_version === p.from_version) {
    return { ok: false, reason: `rejected: to_version equals from_version ("${p.to_version}")` };
  }
  return { ok: true, reason: `proposal accepted: ${p.from_version} -> ${p.to_version}` };
}

export async function runUpdatePipeline(
  proposal: UpdateProposal,
  deps: UpdateDeps,
): Promise<UpdateRun> {
  const stages: StageRecord[] = [];
  const mark = (stage: UpdateStage, detail: string): void => {
    stages.push(Object.freeze({ stage, at_ms: deps.clock(), detail }));
  };

  mark('detected', `update available for ${proposal.component}: ${proposal.from_version} -> ${proposal.to_version}`);

  const validation = validateProposal(proposal);
  if (!validation.ok) {
    mark('rejected', validation.reason);
    return finish(stages, 'rejected', false, validation.reason);
  }

  const notes = await deps.readReleaseNotes(proposal);
  mark('notes_read', `release notes read (${notes.length} chars)`);

  const snap = await deps.snapshot(proposal);
  mark('snapshotted', `snapshot ${snap.id} taken (image ${snap.image_ref}, config ${snap.config_ref})`);

  const rollbackPlanFor = (reason: string): RollbackPlan =>
    Object.freeze({
      reason,
      scopes: Object.freeze(['image', 'config'] as const),
      target_image: snap.image_ref,
      target_config_ref: snap.config_ref,
      database: Object.freeze({
        mode: 'none' as const,
        backup_ref: null,
        backup_taken_at_ms: null,
        operator_acknowledged_data_loss: false,
      }),
    });

  try {
    await deps.deployStaging(proposal);
    mark('staging_deployed', 'staging deploy succeeded');
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    const reason = `staging deploy failed: ${msg}; production untouched`;
    mark('rejected', reason);
    return finish(stages, 'rejected', false, reason, { snapshot: snap });
  }

  // All three gates run in parallel: they are independent and the slowest one
  // should set the wall-clock cost, not the sum.
  const checks = await Promise.all(CHECK_KINDS.map((kind) => deps.runCheck(kind, proposal)));
  mark('checks_run', checks.map((c) => `${c.kind}=${c.passed ? 'pass' : 'FAIL'}`).join(', '));

  const failed = checks.filter((c) => !c.passed);
  mark(
    'compared',
    failed.length === 0 ? 'all staging gates passed' : `${failed.length} gate(s) failed`,
  );

  if (failed.length > 0) {
    const reason =
      `staging gates failed (${failed.map((c) => `${c.kind}: ${c.detail}`).join('; ')}); ` +
      'production deploy refused';
    mark('rejected', reason);
    return finish(stages, 'rejected', false, reason, { checks, snapshot: snap });
  }

  mark('awaiting_promotion', 'all gates green; operator promotion required before production');
  const promotion = await deps.requestPromotion({ proposal, checks, release_notes: notes });
  if (!promotion.approved) {
    const reason = `operator promotion not granted by ${promotion.decided_by}: ${promotion.reason}`;
    mark('promotion_denied', reason);
    return finish(stages, 'promotion_denied', false, reason, { checks, snapshot: snap });
  }

  try {
    await deps.deployProduction(proposal);
    mark('production_deployed', `promoted by ${promotion.decided_by}`);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    const rb = await deps.rollback(rollbackPlanFor(`production deploy failed: ${msg}`));
    mark('rolled_back', `production deploy failed (${msg}); rollback status ${rb.status}`);
    return finish(stages, 'rolled_back', false, `production deploy failed: ${msg}`, {
      checks,
      snapshot: snap,
      rollback: rb,
    });
  }

  const verdict = await deps.monitor(proposal);
  mark('monitored', `post-deploy monitor: ${verdict.healthy ? 'healthy' : 'UNHEALTHY'} — ${verdict.detail}`);

  if (!verdict.healthy) {
    const rb = await deps.rollback(rollbackPlanFor(`post-deploy monitor unhealthy: ${verdict.detail}`));
    mark('rolled_back', `auto-rollback triggered; status ${rb.status}`);
    return finish(
      stages,
      'rolled_back',
      false,
      `post-deploy health failed (${verdict.detail}); auto-rollback status "${rb.status}"`,
      { checks, snapshot: snap, rollback: rb },
    );
  }

  const reason = `update completed: ${proposal.component} ${proposal.from_version} -> ${proposal.to_version}`;
  mark('completed', reason);
  return finish(stages, 'completed', true, reason, { checks, snapshot: snap });
}
