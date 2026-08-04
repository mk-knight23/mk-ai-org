import test from 'node:test';
import assert from 'node:assert/strict';

import {
  CHECK_KINDS,
  FLOATING_TAGS,
  imageRefIsPinned,
  isPinnedVersion,
  runUpdatePipeline,
  validateProposal,
} from './update-pipeline.ts';
import type {
  CheckKind,
  CheckResult,
  MonitorVerdict,
  PromotionDecision,
  SnapshotRef,
  UpdateDeps,
  UpdateProposal,
} from './update-pipeline.ts';
import type { RollbackOutcome, RollbackPlan } from './rollback.ts';
import { manualClock } from './fakes.ts';

const PROPOSAL: UpdateProposal = Object.freeze({
  component: 'task-service',
  from_version: '1.4.2',
  to_version: '1.5.0',
  image_ref: 'registry.internal/task-service:1.5.0',
  release_notes_url: 'https://registry.internal/notes/1.5.0',
});

interface Spy {
  readonly deps: UpdateDeps;
  readonly calls: Record<string, number>;
  readonly rollbackPlans: RollbackPlan[];
}

function completedRollback(plan: RollbackPlan): RollbackOutcome {
  return Object.freeze({
    status: 'completed' as const,
    steps: Object.freeze([]),
    data_loss: Object.freeze({
      lossy: false,
      window_seconds: 0,
      acknowledgement_required: false,
      statement: 'image/config only',
    }),
    verified_healthy: true,
    reason: `fake rollback of ${plan.scopes.join(',')}`,
    event: null,
  });
}

function spy(
  over: {
    readonly checks?: Partial<Record<CheckKind, boolean>>;
    readonly promotion?: PromotionDecision;
    readonly monitor?: MonitorVerdict;
    readonly failStaging?: boolean;
    readonly failProduction?: boolean;
  } = {},
): Spy {
  const clock = manualClock(1_700_000_000_000);
  const calls: Record<string, number> = {
    readReleaseNotes: 0,
    snapshot: 0,
    deployStaging: 0,
    runCheck: 0,
    requestPromotion: 0,
    deployProduction: 0,
    monitor: 0,
    rollback: 0,
  };
  const rollbackPlans: RollbackPlan[] = [];

  const deps: UpdateDeps = {
    clock: clock.now,
    readReleaseNotes: async () => {
      calls.readReleaseNotes += 1;
      clock.advance(10);
      return 'fixes a queue drain bug';
    },
    snapshot: async (): Promise<SnapshotRef> => {
      calls.snapshot += 1;
      clock.advance(10);
      return {
        id: 'snap-1',
        image_ref: 'registry.internal/task-service:1.4.2',
        config_ref: 'cfg-2026-08-04',
        taken_at_ms: clock.now(),
      };
    },
    deployStaging: async () => {
      calls.deployStaging += 1;
      clock.advance(10);
      if (over.failStaging === true) throw new Error('staging container failed to start');
    },
    runCheck: async (kind: CheckKind): Promise<CheckResult> => {
      calls.runCheck += 1;
      const passed = over.checks?.[kind] ?? true;
      return { kind, passed, detail: passed ? 'pass' : `${kind} gate failed` };
    },
    requestPromotion: async (): Promise<PromotionDecision> => {
      calls.requestPromotion += 1;
      return over.promotion ?? { approved: true, decided_by: 'telegram:operator', reason: 'looks good' };
    },
    deployProduction: async () => {
      calls.deployProduction += 1;
      clock.advance(10);
      if (over.failProduction === true) throw new Error('production deploy exited non-zero');
    },
    monitor: async (): Promise<MonitorVerdict> => {
      calls.monitor += 1;
      clock.advance(10);
      return over.monitor ?? { healthy: true, detail: 'error rate nominal' };
    },
    rollback: async (plan: RollbackPlan): Promise<RollbackOutcome> => {
      calls.rollback += 1;
      rollbackPlans.push(plan);
      return completedRollback(plan);
    },
  };
  return { deps, calls, rollbackPlans };
}

test('isPinnedVersion accepts digests and semver, rejects every floating tag', () => {
  assert.equal(isPinnedVersion('1.5.0'), true);
  assert.equal(isPinnedVersion('v1.5.0'), true);
  assert.equal(isPinnedVersion('1.5'), true);
  assert.equal(isPinnedVersion('1.5.0-rc.1'), true);
  assert.equal(isPinnedVersion('sha256:0123456789abcdef0123456789abcdef'), true);

  for (const tag of FLOATING_TAGS) {
    assert.equal(isPinnedVersion(tag), false, `"${tag}" must be rejected`);
    assert.equal(isPinnedVersion(tag.toUpperCase()), false, `"${tag}" must be case-insensitive`);
  }
  assert.equal(isPinnedVersion(''), false);
  assert.equal(isPinnedVersion('   '), false);
});

test('imageRefIsPinned rejects untagged and floating image references', () => {
  assert.equal(imageRefIsPinned('registry.internal/task-service:1.5.0'), true);
  assert.equal(
    imageRefIsPinned('registry.internal/task-service@sha256:0123456789abcdef0123456789abcdef'),
    true,
  );
  assert.equal(imageRefIsPinned('registry.internal/task-service:latest'), false);
  assert.equal(imageRefIsPinned('registry.internal/task-service'), false, 'untagged is implicitly latest');
  assert.equal(imageRefIsPinned('registry.internal:5000/task-service'), false);
});

test('a floating-tag update is REJECTED before any snapshot or deploy happens', async () => {
  const s = spy();
  const run = await runUpdatePipeline(
    { ...PROPOSAL, to_version: 'latest', image_ref: 'registry.internal/task-service:latest' },
    s.deps,
  );

  assert.equal(run.ok, false);
  assert.equal(run.final_stage, 'rejected');
  assert.match(run.reason, /is not a pinned version/);
  assert.equal(s.calls.snapshot, 0, 'no snapshot may be taken for a floating tag');
  assert.equal(s.calls.deployStaging, 0);
  assert.equal(s.calls.runCheck, 0);
  assert.equal(s.calls.deployProduction, 0);
  assert.equal(s.calls.rollback, 0);
  assert.deepEqual(run.stages.map((x) => x.stage), ['detected', 'rejected']);
});

test('a floating image ref with a pinned version is still rejected', async () => {
  const s = spy();
  const run = await runUpdatePipeline(
    { ...PROPOSAL, image_ref: 'registry.internal/task-service:nightly' },
    s.deps,
  );
  assert.equal(run.final_stage, 'rejected');
  assert.match(run.reason, /image_ref .* is not pinned/);
  assert.equal(s.calls.snapshot, 0);
});

test('validateProposal rejects a no-op upgrade', () => {
  const v = validateProposal({ ...PROPOSAL, to_version: PROPOSAL.from_version });
  assert.equal(v.ok, false);
  assert.match(v.reason, /to_version equals from_version/);
});

test('happy path walks every stage in order and completes', async () => {
  const s = spy();
  const run = await runUpdatePipeline(PROPOSAL, s.deps);

  assert.equal(run.ok, true);
  assert.equal(run.final_stage, 'completed');
  assert.deepEqual(run.stages.map((x) => x.stage), [
    'detected',
    'notes_read',
    'snapshotted',
    'staging_deployed',
    'checks_run',
    'compared',
    'awaiting_promotion',
    'production_deployed',
    'monitored',
    'completed',
  ]);
  assert.equal(s.calls.rollback, 0);
  assert.equal(run.snapshot?.id, 'snap-1');
  assert.equal(run.checks.length, CHECK_KINDS.length);
});

test('the three staging gates run in parallel, not sequentially', async () => {
  // A 3-way barrier: each check blocks until all three have been entered. Sequential
  // dispatch can never satisfy it, so the barrier would fall through to the escape
  // hatch and the assertions below would fail.
  const clock = manualClock(0);
  let entered = 0;
  let peakConcurrency = 0;
  let releaseBarrier: () => void = () => {};
  const barrier = new Promise<void>((resolve) => {
    releaseBarrier = resolve;
  });
  let barrierSatisfied = false;

  const base = spy();
  const deps: UpdateDeps = {
    ...base.deps,
    clock: clock.now,
    runCheck: async (kind: CheckKind): Promise<CheckResult> => {
      entered += 1;
      peakConcurrency = Math.max(peakConcurrency, entered);
      if (entered === CHECK_KINDS.length) {
        barrierSatisfied = true;
        releaseBarrier();
      }
      // Escape hatch so a sequential implementation fails fast instead of hanging.
      const escape = new Promise<void>((resolve) => {
        const h = setTimeout(resolve, 200);
        void barrier.then(() => clearTimeout(h));
      });
      await Promise.race([barrier, escape]);
      entered -= 1;
      return { kind, passed: true, detail: 'pass' };
    },
  };

  const run = await runUpdatePipeline(PROPOSAL, deps);
  assert.equal(run.ok, true);
  assert.equal(barrierSatisfied, true, 'all three gates must be in flight simultaneously');
  assert.equal(peakConcurrency, CHECK_KINDS.length);
  assert.equal(run.checks.length, CHECK_KINDS.length);
});

test('a failed security gate refuses production and never asks for promotion', async () => {
  const s = spy({ checks: { security: false } });
  const run = await runUpdatePipeline(PROPOSAL, s.deps);

  assert.equal(run.ok, false);
  assert.equal(run.final_stage, 'rejected');
  assert.match(run.reason, /staging gates failed \(security: security gate failed\)/);
  assert.equal(s.calls.requestPromotion, 0);
  assert.equal(s.calls.deployProduction, 0);
  assert.equal(run.checks.filter((c) => !c.passed).length, 1);
});

test('all gates green is NOT enough: production requires operator promotion', async () => {
  const s = spy({
    promotion: { approved: false, decided_by: 'telegram:operator', reason: 'want to read notes first' },
  });
  const run = await runUpdatePipeline(PROPOSAL, s.deps);

  assert.equal(run.ok, false);
  assert.equal(run.final_stage, 'promotion_denied');
  assert.match(run.reason, /operator promotion not granted by telegram:operator/);
  assert.equal(s.calls.requestPromotion, 1);
  assert.equal(s.calls.deployProduction, 0, 'production must not be touched without promotion');
  assert.equal(s.calls.rollback, 0, 'nothing was deployed, so nothing to roll back');
});

test('AUTO-ROLLBACK fires when the post-deploy health check fails', async () => {
  const s = spy({ monitor: { healthy: false, detail: '5xx rate 38% over 3 minutes' } });
  const run = await runUpdatePipeline(PROPOSAL, s.deps);

  assert.equal(run.ok, false);
  assert.equal(run.final_stage, 'rolled_back');
  assert.equal(run.rolled_back, true);
  assert.equal(s.calls.rollback, 1, 'exactly one rollback must be triggered');
  assert.match(run.reason, /post-deploy health failed \(5xx rate 38% over 3 minutes\)/);
  assert.equal(run.rollback?.status, 'completed');

  // The rollback targets the snapshot taken before the deploy — a pinned image.
  const plan = s.rollbackPlans[0];
  assert.equal(plan?.target_image, 'registry.internal/task-service:1.4.2');
  assert.equal(plan?.target_config_ref, 'cfg-2026-08-04');
  assert.deepEqual([...(plan?.scopes ?? [])], ['image', 'config']);
  assert.equal(plan?.database.mode, 'none', 'a routine version rollback must not touch the database');
  assert.ok(imageRefIsPinned(plan?.target_image as string));
});

test('a failed production deploy also auto-rolls back', async () => {
  const s = spy({ failProduction: true });
  const run = await runUpdatePipeline(PROPOSAL, s.deps);

  assert.equal(run.final_stage, 'rolled_back');
  assert.equal(s.calls.rollback, 1);
  assert.equal(s.calls.monitor, 0, 'no point monitoring a deploy that never landed');
  assert.match(run.reason, /production deploy failed/);
});

test('a failed staging deploy stops the pipeline and leaves production alone', async () => {
  const s = spy({ failStaging: true });
  const run = await runUpdatePipeline(PROPOSAL, s.deps);

  assert.equal(run.final_stage, 'rejected');
  assert.match(run.reason, /staging deploy failed/);
  assert.equal(s.calls.runCheck, 0);
  assert.equal(s.calls.deployProduction, 0);
  assert.equal(s.calls.rollback, 0, 'production was never changed, so no rollback is needed');
});

test('runs are frozen', async () => {
  const s = spy();
  const run = await runUpdatePipeline(PROPOSAL, s.deps);
  assert.throws(() => {
    (run as { ok: boolean }).ok = false;
  }, TypeError);
});
