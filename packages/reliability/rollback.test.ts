import test from 'node:test';
import assert from 'node:assert/strict';

import { describeDataLossWindow, executeRollback } from './rollback.ts';
import type { RollbackDeps, RollbackPlan } from './rollback.ts';
import { manualClock } from './fakes.ts';

const NOW = 1_700_000_000_000;

function plan(over: Partial<RollbackPlan> = {}): RollbackPlan {
  return Object.freeze({
    reason: 'post-deploy health failed',
    scopes: Object.freeze(['image', 'config'] as const),
    target_image: 'registry.internal/task-service:1.4.2',
    target_config_ref: 'cfg-2026-08-03',
    database: Object.freeze({
      mode: 'none' as const,
      backup_ref: null,
      backup_taken_at_ms: null,
      operator_acknowledged_data_loss: false,
    }),
    ...over,
  });
}

interface Spy {
  readonly deps: RollbackDeps;
  readonly calls: Record<string, number>;
}

function spy(
  over: {
    readonly healthy?: boolean;
    readonly failImage?: boolean;
    readonly healthThrows?: boolean;
  } = {},
): Spy {
  const clock = manualClock(NOW);
  const calls: Record<string, number> = {
    rollbackImage: 0,
    rollbackConfig: 0,
    restoreDatabase: 0,
    applyForwardFix: 0,
    verifyHealth: 0,
  };
  const deps: RollbackDeps = {
    clock: clock.now,
    rollbackImage: async () => {
      calls.rollbackImage += 1;
      if (over.failImage === true) throw new Error('registry unreachable');
    },
    rollbackConfig: async () => {
      calls.rollbackConfig += 1;
    },
    restoreDatabase: async () => {
      calls.restoreDatabase += 1;
    },
    applyForwardFix: async () => {
      calls.applyForwardFix += 1;
    },
    verifyHealth: async () => {
      calls.verifyHealth += 1;
      if (over.healthThrows === true) throw new Error('probe unreachable');
      return over.healthy ?? true;
    },
    newId: () => 'evt-1',
  };
  return { deps, calls };
}

test('image + config rollback is described as non-lossy', () => {
  const loss = describeDataLossWindow(plan(), NOW);
  assert.equal(loss.lossy, false);
  assert.equal(loss.window_seconds, 0);
  assert.equal(loss.acknowledgement_required, false);
  assert.match(loss.statement, /No committed database writes are discarded/);
});

test('a database point-in-time restore states the real data-loss window', () => {
  const p = plan({
    scopes: Object.freeze(['database'] as const),
    database: Object.freeze({
      mode: 'point_in_time_restore' as const,
      backup_ref: 'backup-2026-08-04T02:00Z',
      backup_taken_at_ms: NOW - 3 * 3_600_000,
      operator_acknowledged_data_loss: true,
    }),
  });
  const loss = describeDataLossWindow(p, NOW);
  assert.equal(loss.lossy, true);
  assert.equal(loss.window_seconds, 10_800);
  assert.equal(loss.acknowledgement_required, true);
  assert.match(loss.statement, /DISCARDS every committed write made in the last 10800s/);
  assert.match(loss.statement, /permanent data loss/);
});

test('an unbounded loss window is reported as UNKNOWN, never as zero', () => {
  const p = plan({
    scopes: Object.freeze(['database'] as const),
    database: Object.freeze({
      mode: 'point_in_time_restore' as const,
      backup_ref: 'backup-unknown-time',
      backup_taken_at_ms: null,
      operator_acknowledged_data_loss: true,
    }),
  });
  const loss = describeDataLossWindow(p, NOW);
  assert.equal(loss.lossy, true);
  assert.equal(loss.window_seconds, -1);
  assert.match(loss.statement, /UNKNOWN — no backup timestamp supplied/);
});

test('forward_fix is described as non-lossy but still needing review', () => {
  const p = plan({
    scopes: Object.freeze(['database'] as const),
    database: Object.freeze({
      mode: 'forward_fix' as const,
      backup_ref: null,
      backup_taken_at_ms: null,
      operator_acknowledged_data_loss: false,
    }),
  });
  const loss = describeDataLossWindow(p, NOW);
  assert.equal(loss.lossy, false);
  assert.match(loss.statement, /rolled FORWARD with a corrective migration/);
  assert.match(loss.statement, /must itself be reviewed and tested/);
});

test('image and config rollback completes and verifies health', async () => {
  const s = spy();
  const out = await executeRollback(plan(), s.deps);

  assert.equal(out.status, 'completed');
  assert.equal(out.verified_healthy, true);
  assert.equal(s.calls.rollbackImage, 1);
  assert.equal(s.calls.rollbackConfig, 1);
  assert.equal(s.calls.verifyHealth, 1);
  assert.equal(s.calls.restoreDatabase, 0);
  assert.deepEqual(out.steps.map((x) => x.scope), ['image', 'config']);
  assert.ok(out.steps.every((x) => x.ok));
  assert.equal(out.event, null);
});

test('a database rollback is REFUSED without an explicit operator acknowledgement', async () => {
  const s = spy();
  const p = plan({
    scopes: Object.freeze(['database'] as const),
    database: Object.freeze({
      mode: 'point_in_time_restore' as const,
      backup_ref: 'backup-1',
      backup_taken_at_ms: NOW - 600_000,
      operator_acknowledged_data_loss: false,
    }),
  });

  const out = await executeRollback(p, s.deps);
  assert.equal(out.status, 'refused');
  assert.match(out.reason, /refusing database rollback without operator acknowledgement/);
  assert.match(out.reason, /DISCARDS every committed write made in the last 600s/);
  assert.equal(s.calls.restoreDatabase, 0, 'no restore may be attempted');
  assert.equal(s.calls.verifyHealth, 0);
});

test('an acknowledged database restore proceeds and carries the loss statement', async () => {
  const s = spy();
  const p = plan({
    scopes: Object.freeze(['database'] as const),
    database: Object.freeze({
      mode: 'point_in_time_restore' as const,
      backup_ref: 'backup-1',
      backup_taken_at_ms: NOW - 600_000,
      operator_acknowledged_data_loss: true,
    }),
  });

  const out = await executeRollback(p, s.deps);
  assert.equal(out.status, 'completed');
  assert.equal(s.calls.restoreDatabase, 1);
  assert.equal(out.data_loss.lossy, true);
  assert.match(out.steps[0]?.detail ?? '', /restored from backup-1/);
  assert.match(out.steps[0]?.detail ?? '', /DISCARDS every committed write/);
  assert.match(out.reason, /permanent data loss/);
});

test('forward_fix runs the migration and never touches a backup', async () => {
  const s = spy();
  const p = plan({
    scopes: Object.freeze(['database'] as const),
    database: Object.freeze({
      mode: 'forward_fix' as const,
      backup_ref: null,
      backup_taken_at_ms: null,
      operator_acknowledged_data_loss: false,
    }),
  });
  const out = await executeRollback(p, s.deps);
  assert.equal(out.status, 'completed');
  assert.equal(s.calls.applyForwardFix, 1);
  assert.equal(s.calls.restoreDatabase, 0);
  assert.equal(out.data_loss.lossy, false);
});

test('post-rollback health failure is reported and opens an incident', async () => {
  const s = spy({ healthy: false });
  const out = await executeRollback(plan(), s.deps);

  assert.equal(out.status, 'failed_verification');
  assert.equal(out.verified_healthy, false);
  assert.match(out.reason, /post-rollback health check reported unhealthy/);
  assert.match(out.reason, /operator action required/);
  assert.equal(out.event?.type, 'incident.opened');
  assert.equal(out.event?.actor, 'reliability.rollback');
  assert.equal(s.calls.rollbackImage, 1, 'the rollback steps still ran');
});

test('a throwing health probe is treated as unverified, not as healthy', async () => {
  const s = spy({ healthThrows: true });
  const out = await executeRollback(plan(), s.deps);
  assert.equal(out.status, 'failed_verification');
  assert.match(out.reason, /post-rollback health check threw: probe unreachable/);
});

test('a failing rollback step aborts the remaining scopes', async () => {
  const s = spy({ failImage: true });
  const out = await executeRollback(plan(), s.deps);

  assert.equal(out.status, 'failed');
  assert.match(out.reason, /rollback aborted at scope "image": registry unreachable/);
  assert.equal(s.calls.rollbackConfig, 0, 'later scopes must not run after a failure');
  assert.equal(s.calls.verifyHealth, 0);
  assert.equal(out.event?.type, 'incident.opened');
  assert.equal(out.steps[0]?.ok, false);
});

test('incomplete plans are refused rather than half-applied', async () => {
  const s = spy();
  assert.equal((await executeRollback(plan({ scopes: Object.freeze([]) }), s.deps)).status, 'refused');
  assert.equal((await executeRollback(plan({ target_image: null }), s.deps)).status, 'refused');
  assert.equal(
    (await executeRollback(plan({ target_config_ref: null }), s.deps)).status,
    'refused',
  );

  const noBackupRef = await executeRollback(
    plan({
      scopes: Object.freeze(['database'] as const),
      database: Object.freeze({
        mode: 'point_in_time_restore' as const,
        backup_ref: null,
        backup_taken_at_ms: NOW - 1_000,
        operator_acknowledged_data_loss: true,
      }),
    }),
    s.deps,
  );
  assert.equal(noBackupRef.status, 'refused');
  assert.match(noBackupRef.reason, /no backup_ref supplied/);
  assert.equal(s.calls.rollbackImage, 0);
  assert.equal(s.calls.restoreDatabase, 0);
});

test('outcomes are frozen', async () => {
  const s = spy();
  const out = await executeRollback(plan(), s.deps);
  assert.throws(() => {
    (out as { status: string }).status = 'completed';
  }, TypeError);
});
