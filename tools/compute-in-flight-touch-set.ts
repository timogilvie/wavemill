#!/usr/bin/env -S npx tsx
/**
 * Compute the touch set of one in-flight task worktree (HOK-3306, picker 3/9):
 * its declared scope unioned with its branch's own diff
 * (`computeInFlightTouchSet`, HOK-3660). The monitor's async job runner wraps
 * this tool and publishes its output as a condition-keyed result marker so the
 * picker never spawns `git diff` on the hot pass. Any git failure exits
 * non-zero: no partial set is printed.
 *
 * The runner is responsible for defending against mid-run head moves; this
 * tool just prints `{files, declaredSource, declaredFiles, diffFiles}` to
 * stdout.
 *
 * HOK-3373: the worktree must resolve to a registered git worktree of the
 * milled repo (`task-worktree-resolver.ts`). Anything else exits 3 with no
 * output: `git -C <plain dir>` walks up to the enclosing checkout, which is
 * how one dead task once "touched" every file of main (HOK-2595). The
 * monitor treats a non-registered worktree as an unknown touch set.
 */

import { runTool } from '../shared/lib/tool-runner.ts';
import { taskWorktreePathStatus } from '../shared/lib/task-worktree-resolver.ts';
import { computeInFlightTouchSet } from '../shared/lib/in-flight-touch-sets.ts';

/** Exit status for "worktree is not a registered task worktree". */
const UNRESOLVED_WORKTREE_EXIT_CODE = 3;

runTool({
  name: 'compute-in-flight-touch-set',
  description: 'Compute the touch set (declared scope plus branch diff) of one in-flight task worktree',
  options: {
    'worktree-dir': { type: 'string', description: 'The task worktree' },
    'base-branch': { type: 'string', description: 'Integration base to diff against' },
    'head-sha': { type: 'string', description: 'Head commit to diff (default HEAD; the runner re-checks)' },
    'base-sha': { type: 'string', description: 'Pin the base to this commit (the runner keys its cache on it)' },
    'feature-dir': { type: 'string', description: 'Task feature dir (plan.md and the task packet)' },
    'repo-dir': { type: 'string', description: 'Milled repo the worktree must belong to (default: $WAVEMILL_MILLED_REPO_DIR, $REPO_DIR, cwd)' },
  },
  examples: [
    'npx tsx tools/compute-in-flight-touch-set.ts --worktree-dir /path/to/wt --feature-dir /path/to/wt/features/slug --base-branch main',
  ],
  async run({ args }) {
    const worktree = args['worktree-dir'];
    if (typeof worktree !== 'string' || worktree.length === 0) {
      throw new Error('--worktree-dir is required');
    }
    const featureDir = args['feature-dir'];
    if (typeof featureDir !== 'string' || featureDir.length === 0) {
      throw new Error('--feature-dir is required');
    }
    const base = typeof args['base-branch'] === 'string' && args['base-branch'].length > 0
      ? args['base-branch']
      : 'main';
    const repoDir = (typeof args['repo-dir'] === 'string' && args['repo-dir'])
      || process.env.WAVEMILL_MILLED_REPO_DIR
      || process.env.REPO_DIR
      || process.cwd();
    const resolved = taskWorktreePathStatus(repoDir, worktree);
    if (resolved.status !== 'registered') {
      process.stderr.write(
        `compute-in-flight-touch-set: ${worktree} is ${resolved.status}${resolved.detail ? ` (${resolved.detail})` : ''}; touch set unknown\n`,
      );
      process.exitCode = UNRESOLVED_WORKTREE_EXIT_CODE;
      return;
    }

    const { evidence: _evidence, ...touchSet } = computeInFlightTouchSet({
      worktree,
      featureDir,
      baseRef: base,
      baseSha: typeof args['base-sha'] === 'string' ? args['base-sha'] : undefined,
      headSha: typeof args['head-sha'] === 'string' ? args['head-sha'] : undefined,
    });
    process.stdout.write(`${JSON.stringify(touchSet)}\n`);
  },
});
