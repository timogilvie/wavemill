/**
 * Separate-clock test (HOK-3808, REQ-F7): candidate cache (backlog refresh),
 * in-flight marker (async job, 30s timeout), and declared scope (plan,
 * amended later) run on different clocks.
 *
 * The marker/cache-key staleness mechanics themselves (`monitor-async-jobs.sh`'s
 * `in_flight_declared_scope_digest`/`in_flight_touch_set_gate`, read-only per
 * the plan's Scope In) are already exercised end-to-end, with a real marker
 * file and a real amended `plan.md`, by `tests/async-in-flight-touch-set.test.sh`
 * scenarios 9, 9b and 11 ("a changed declared scope is never served the older
 * set"). This file covers the `shared/lib` piece of that same guarantee that a
 * unit test can exercise directly: the declared scope `computeInFlightTouchSet`
 * reports for a real worktree genuinely changes when `plan.md` is amended (the
 * input the shell-side digest is a hash of), and the picker's unknown-in-flight
 * fallback genuinely holds every candidate — both against real `shared/lib`
 * code, not a reimplementation of it.
 */

import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { computeInFlightTouchSet } from './in-flight-touch-sets.ts';
import { selectLaunchSet, type InFlightTask, type QueuePlan } from './plan-queue-utils.ts';

function git(repo: string, ...args: string[]): void {
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', '-C', repo, ...args]);
}

function write(repo: string, file: string, text: string): void {
  mkdirSync(dirname(join(repo, file)), { recursive: true });
  writeFileSync(join(repo, file), text);
}

test('separate-clock: an amended plan.md changes computeInFlightTouchSet\'s real declared scope (D1 -> D2)', () => {
  const repo = mkdtempSync(join(tmpdir(), 'touch-set-clock-'));
  try {
    git(repo, 'init', '-q', '-b', 'integration');
    write(repo, '.gitignore', 'features/*/\n');
    write(repo, 'old.ts', 'base\n');
    write(repo, 'new.ts', 'base\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'base');
    git(repo, 'checkout', '-q', '-b', 'task');

    const featureDir = join(repo, 'features', 'task');

    // D1: the candidate cache's original snapshot of the declared scope.
    write(repo, 'features/task/plan.md', '## Files to Modify\n- `old.ts`\n');
    const atD1 = computeInFlightTouchSet({ worktree: repo, featureDir, baseRef: 'integration' });
    assert.deepEqual(atD1.declaredFiles, ['old.ts']);
    assert.equal(atD1.declaredSource, 'contract');

    // The plan is amended — a different clock than the one that cached D1's
    // marker. D2's real computeInFlightTouchSet call must not serve D1's set.
    write(repo, 'features/task/plan.md', '## Files to Modify\n- `new.ts`\n');
    const atD2 = computeInFlightTouchSet({ worktree: repo, featureDir, baseRef: 'integration' });
    assert.deepEqual(atD2.declaredFiles, ['new.ts']);
    assert.notDeepEqual(atD1.declaredFiles, atD2.declaredFiles, 'the amendment must change the recomputed set');
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('separate-clock: an unknown in-flight touch set still holds every available candidate', () => {
  const plan: QueuePlan = {
    availableNow: ['HOK-100', 'HOK-101'],
    queuedAfterDependencies: [],
    avoidRunningTogether: [],
    sharedSurfaceConflicts: [],
    needsTriage: [],
  };
  const unknownInFlight: InFlightTask[] = [{ id: 'HOK-900', touchSet: 'unknown' }];
  const result = selectLaunchSet(
    plan,
    [
      { id: 'HOK-100', score: 90 },
      { id: 'HOK-101', score: 80 },
    ],
    { freeSlots: 3, inFlight: unknownInFlight },
  );

  assert.deepEqual(result.launchNext, []);
  assert.deepEqual(result.held.map((h) => h.id).sort(), ['HOK-100', 'HOK-101']);
  for (const held of result.held) {
    assert.equal(held.reason, 'conflicts_with_in_flight');
    assert.ok(held.detail.kind === 'conflicts_with_in_flight' && held.detail.touchSetUnknown);
  }
});
