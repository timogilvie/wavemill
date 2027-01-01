import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import {
  DEFAULT_IGNORE_PATTERNS,
  augmentPlanWithInFlight,
  computeBranchOwnTouchSet,
  computeInFlightTouchSet,
  filterIgnoredFiles,
  findFileOverlap,
  isIgnoredPath,
  parseInFlightFile,
  parseInFlightJson,
  type InFlightTouchSet,
} from './in-flight-touch-sets.ts';
import { selectLaunchSet, type QueuePlan } from './plan-queue-utils.ts';

const emptyPlan: QueuePlan = {
  availableNow: [],
  queuedAfterDependencies: [],
  avoidRunningTogether: [],
  sharedSurfaceConflicts: [],
  needsTriage: [],
};

describe('isIgnoredPath', () => {
  // HOK-3808: `.wavemill/*` rows moved out of DEFAULT_IGNORE_PATTERNS into
  // MILL_OWNED_PATHS; `isIgnoredPath` stays the lock-file-only rule (a
  // lockfile is *tracked* and must never count as a conflict — a different
  // reason from mill-ownership/gitignore state, so it is not absorbed into
  // `isTaskWorkPath`). Mill-owned-path dropping is asserted below through
  // `computeInFlightTouchSet`/`gatherTaskWorkFacts`, the one place that now
  // decides it.
  it('does not ignore a wavemill path itself (that is isTaskWorkPath\'s job)', () => {
    assert.equal(isIgnoredPath('.wavemill/registry/latest/foo.jsonl'), false);
    assert.equal(isIgnoredPath('.wavemill/context/invariant-index.md'), false);
  });

  it('ignores lock files by basename at any depth', () => {
    assert.equal(isIgnoredPath('package-lock.json'), true);
    assert.equal(isIgnoredPath('subdir/package-lock.json'), true);
    assert.equal(isIgnoredPath('pnpm-lock.yaml'), true);
    assert.equal(isIgnoredPath('yarn.lock'), true);
  });

  it('does not ignore normal source files', () => {
    assert.equal(isIgnoredPath('shared/lib/foo.ts'), false);
    assert.equal(isIgnoredPath('tools/plan-queue.ts'), false);
    assert.equal(isIgnoredPath('package.json'), false);
  });

  it('supports custom patterns', () => {
    assert.equal(isIgnoredPath('CHANGELOG.md', ['CHANGELOG.md']), true);
    assert.equal(isIgnoredPath('CHANGELOG.md', DEFAULT_IGNORE_PATTERNS), false);
  });
});

describe('filterIgnoredFiles', () => {
  it('drops ignored paths while preserving order of kept paths', () => {
    const input = [
      'shared/lib/a.ts',
      'tools/b.ts',
      'package-lock.json',
      'shared/lib/c.ts',
    ];
    assert.deepEqual(filterIgnoredFiles(input), [
      'shared/lib/a.ts',
      'tools/b.ts',
      'shared/lib/c.ts',
    ]);
  });
});

describe('findFileOverlap', () => {
  it('returns the sorted intersection', () => {
    const result = findFileOverlap(
      ['tools/b.ts', 'shared/lib/a.ts', 'shared/lib/c.ts'],
      ['shared/lib/c.ts', 'shared/lib/a.ts', 'docs/d.md'],
    );
    assert.deepEqual(result, ['shared/lib/a.ts', 'shared/lib/c.ts']);
  });

  it('is empty when there is no overlap', () => {
    assert.deepEqual(findFileOverlap(['a.ts'], ['b.ts']), []);
  });

  it('is empty when the only overlap is a lock file', () => {
    const result = findFileOverlap(
      ['shared/lib/a.ts', 'package-lock.json'],
      ['package-lock.json', 'shared/lib/b.ts'],
    );
    assert.deepEqual(result, []);
  });

  it('deduplicates the output', () => {
    const result = findFileOverlap(
      ['shared/lib/a.ts', 'shared/lib/a.ts'],
      ['shared/lib/a.ts'],
    );
    assert.deepEqual(result, ['shared/lib/a.ts']);
  });
});

describe('parseInFlightJson', () => {
  it('parses rows with and without PR numbers and defaults source to actual', () => {
    const result = parseInFlightJson(
      JSON.stringify([
        { id: 'HOK-1', prNumber: 10, files: ['a.ts', 'b.ts'] },
        { id: 'HOK-2', files: [] },
        { id: 'HOK-3', files: ['c.ts'], source: 'predicted', phase: 'planning' },
      ]),
      'test',
    );
    assert.equal(result.length, 3);
    assert.equal(result[0]?.id, 'HOK-1');
    assert.equal(result[0]?.prNumber, 10);
    assert.deepEqual(result[0]?.files, ['a.ts', 'b.ts']);
    assert.equal(result[0]?.source, 'actual');
    assert.equal(result[1]?.prNumber, undefined);
    assert.equal(result[2]?.source, 'predicted');
    assert.equal(result[2]?.phase, 'planning');
  });

  it('deduplicates and sorts files per row', () => {
    const result = parseInFlightJson(
      JSON.stringify([{ id: 'HOK-1', files: ['b.ts', 'a.ts', 'b.ts'] }]),
      'test',
    );
    assert.deepEqual(result[0]?.files, ['a.ts', 'b.ts']);
  });

  it('throws on non-array JSON', () => {
    assert.throws(() => parseInFlightJson('{}', 'test'), /must be an array/);
  });

  it('throws on malformed JSON with the source path', () => {
    assert.throws(() => parseInFlightJson('{not json', 'in-flight.json'), /in-flight\.json/);
  });

  it('throws on rows without an id', () => {
    assert.throws(() => parseInFlightJson(JSON.stringify([{ files: ['a.ts'] }]), 'test'), /id/);
  });
});

describe('parseInFlightFile', () => {
  it('round-trips through disk', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wm-inflight-'));
    try {
      const path = join(dir, 'in-flight.json');
      writeFileSync(
        path,
        JSON.stringify([{ id: 'HOK-1', prNumber: 7, files: ['a.ts'] }]),
      );
      const result = parseInFlightFile(path);
      assert.deepEqual(result, [
        { id: 'HOK-1', prNumber: 7, files: ['a.ts'], source: 'actual' },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('includes the file path on a read error', () => {
    assert.throws(
      () => parseInFlightFile('/nonexistent/path/does/not/exist.json'),
      /does\/not\/exist\.json/,
    );
  });
});

describe('augmentPlanWithInFlight', () => {
  it('synthesizes a conflict edge for a candidate overlapping an in-flight task', () => {
    const plan: QueuePlan = { ...emptyPlan, availableNow: ['HOK-A'] };
    const inFlight: InFlightTouchSet[] = [
      { id: 'HOK-X', prNumber: 42, files: ['shared/lib/foo.ts'], source: 'actual' },
    ];
    const candidateTouchSets = new Map<string, readonly string[]>([
      ['HOK-A', ['shared/lib/foo.ts', 'shared/lib/bar.ts']],
    ]);
    const augmented = augmentPlanWithInFlight(plan, inFlight, candidateTouchSets);
    assert.equal(augmented.sharedSurfaceConflicts?.length, 1);
    assert.deepEqual(augmented.sharedSurfaceConflicts?.[0]?.files, ['shared/lib/foo.ts']);
    assert.equal(augmented.sharedSurfaceConflicts?.[0]?.source, 'inferred');
  });

  // protects: in-flight augmentation must not drop a size hold, or a task held
  // for being oversized becomes launchable once a conflict edge is added.
  it('preserves size holds through augmentation', () => {
    const plan: QueuePlan = {
      ...emptyPlan,
      sizeHolds: {
        'HOK-BIG': {
          reasons: ['lines', 'files'],
          addedLines: 1500,
          fileCount: 14,
          coreFiles: [],
          slices: ['Slice A', 'Slice B'],
        },
      },
    };
    const augmented = augmentPlanWithInFlight(plan, [], new Map());
    assert.deepEqual(augmented.sizeHolds, plan.sizeHolds);
  });

  it('emits no edge when the overlap is entirely ignored', () => {
    // A lock file: the unconditional, distinct rule (HOK-3808) — not a
    // mill-owned path, which the builders filter out before either touch set
    // ever reaches this function.
    const plan: QueuePlan = { ...emptyPlan, availableNow: ['HOK-A'] };
    const inFlight: InFlightTouchSet[] = [
      { id: 'HOK-X', files: ['package-lock.json'], source: 'actual' },
    ];
    const candidateTouchSets = new Map<string, readonly string[]>([
      ['HOK-A', ['package-lock.json']],
    ]);
    const augmented = augmentPlanWithInFlight(plan, inFlight, candidateTouchSets);
    assert.deepEqual(augmented.sharedSurfaceConflicts, []);
  });

  it('unions files for a duplicate pair without duplicating edges', () => {
    const plan: QueuePlan = {
      ...emptyPlan,
      availableNow: ['HOK-A'],
      sharedSurfaceConflicts: [
        { a: 'HOK-A', b: 'HOK-X', files: ['shared/lib/bar.ts'], source: 'explicit' },
      ],
    };
    const inFlight: InFlightTouchSet[] = [
      { id: 'HOK-X', files: ['shared/lib/foo.ts', 'shared/lib/bar.ts'], source: 'actual' },
    ];
    const candidateTouchSets = new Map<string, readonly string[]>([
      ['HOK-A', ['shared/lib/foo.ts', 'shared/lib/bar.ts']],
    ]);
    const augmented = augmentPlanWithInFlight(plan, inFlight, candidateTouchSets);
    assert.equal(augmented.sharedSurfaceConflicts?.length, 1);
    assert.deepEqual(
      augmented.sharedSurfaceConflicts?.[0]?.files,
      ['shared/lib/bar.ts', 'shared/lib/foo.ts'],
    );
  });

  it('emits no edges when candidateTouchSets is empty', () => {
    const plan: QueuePlan = { ...emptyPlan, availableNow: ['HOK-A'] };
    const inFlight: InFlightTouchSet[] = [
      { id: 'HOK-X', files: ['shared/lib/foo.ts'], source: 'actual' },
    ];
    const augmented = augmentPlanWithInFlight(plan, inFlight, new Map());
    assert.deepEqual(augmented.sharedSurfaceConflicts, []);
  });

  it('is pure — input plan not mutated', () => {
    const plan: QueuePlan = {
      ...emptyPlan,
      availableNow: ['HOK-A'],
      sharedSurfaceConflicts: [{ a: 'HOK-A', b: 'HOK-B', files: [] }],
    };
    const originalLength = plan.sharedSurfaceConflicts?.length ?? 0;
    const inFlight: InFlightTouchSet[] = [
      { id: 'HOK-X', files: ['shared/lib/foo.ts'], source: 'actual' },
    ];
    const candidateTouchSets = new Map<string, readonly string[]>([
      ['HOK-A', ['shared/lib/foo.ts']],
    ]);
    augmentPlanWithInFlight(plan, inFlight, candidateTouchSets);
    assert.equal(plan.sharedSurfaceConflicts?.length, originalLength);
  });

  it('round-trips through selectLaunchSet: candidate is held with conflicts_with_in_flight', () => {
    const plan: QueuePlan = {
      ...emptyPlan,
      availableNow: ['HOK-A'],
    };
    const inFlight: InFlightTouchSet[] = [
      { id: 'HOK-X', prNumber: 1234, files: ['shared/lib/foo.ts'], source: 'actual' },
    ];
    const candidateTouchSets = new Map<string, readonly string[]>([
      ['HOK-A', ['shared/lib/foo.ts']],
    ]);
    const augmented = augmentPlanWithInFlight(plan, inFlight, candidateTouchSets);
    const result = selectLaunchSet(
      augmented,
      [{ id: 'HOK-A', score: 1, touchSetKnown: true }],
      { freeSlots: 1, inFlight },
    );
    assert.deepEqual(result.launchNext, []);
    assert.equal(result.held.length, 1);
    const held = result.held[0]!;
    assert.equal(held.id, 'HOK-A');
    assert.equal(held.reason, 'conflicts_with_in_flight');
    if (held.detail.kind !== 'conflicts_with_in_flight') {
      assert.fail(`expected conflicts_with_in_flight, got ${held.detail.kind}`);
    }
    assert.equal(held.detail.taskId, 'HOK-X');
    assert.equal(held.detail.prNumber, 1234);
    assert.deepEqual(held.detail.files, ['shared/lib/foo.ts']);
  });

  it('releases a held candidate once the in-flight task is gone', () => {
    const plan: QueuePlan = { ...emptyPlan, availableNow: ['HOK-A'] };
    const candidateTouchSets = new Map<string, readonly string[]>([
      ['HOK-A', ['shared/lib/foo.ts']],
    ]);
    // With no in-flight, no edge is synthesized.
    const augmented = augmentPlanWithInFlight(plan, [], candidateTouchSets);
    assert.deepEqual(augmented.sharedSurfaceConflicts, []);
    const result = selectLaunchSet(
      augmented,
      [{ id: 'HOK-A', score: 1, touchSetKnown: true }],
      { freeSlots: 1, inFlight: [] },
    );
    assert.deepEqual(result.launchNext, ['HOK-A']);
    assert.deepEqual(result.held, []);
  });
});

// HOK-3533: the incident shape. The mill's local integration branch is stale
// (behind origin), the task branched from a newer origin tip, and origin has
// moved on again since. The task's own dozen files are its touch set; the
// base-only changes (ci.yml and friends) are not.
describe('computeBranchOwnTouchSet', () => {
  const OWN_FILES = Array.from({ length: 12 }, (_, i) => `shared/lib/own-${String(i).padStart(2, '0')}.ts`);

  function git(repo: string, ...args: string[]): string {
    return execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], {
      cwd: repo,
      encoding: 'utf-8',
    }).trim();
  }
  function commitFiles(repo: string, files: readonly string[], message: string): string {
    for (const file of files) {
      mkdirSync(dirname(join(repo, file)), { recursive: true });
      writeFileSync(join(repo, file), `${message}\n`);
    }
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', message);
    return git(repo, 'rev-parse', 'HEAD');
  }

  /** Returns the repo, with the task branch checked out. */
  function incidentRepo(): { repo: string; originTip: string } {
    const repo = mkdtempSync(join(tmpdir(), 'hok-3533-'));
    git(repo, 'init', '-q', '-b', 'integration');
    commitFiles(repo, ['README.md', '.github/workflows/ci.yml'], 'root');
    // Local `integration` stays here: the stale checkout.
    git(repo, 'checkout', '-q', '-b', 'origin-sim');
    const branchPoint = commitFiles(repo, ['.github/workflows/ci.yml', 'tools/merged-before.ts'], 'merged before branch point');
    git(repo, 'checkout', '-q', '-b', 'task', branchPoint);
    commitFiles(repo, OWN_FILES, 'task work');
    git(repo, 'checkout', '-q', 'origin-sim');
    const originTip = commitFiles(repo, ['.github/workflows/ci.yml', 'tools/merged-after.ts'], 'merged after branch point');
    git(repo, 'update-ref', 'refs/remotes/origin/integration', originTip);
    git(repo, 'checkout', '-q', 'task');
    git(repo, 'branch', '-q', '-D', 'origin-sim');
    return { repo, originTip };
  }

  it('charges only the branch\'s own changes, not the stale local base nor base-only commits', () => {
    const { repo, originTip } = incidentRepo();
    try {
      const result = computeBranchOwnTouchSet({ worktree: repo, baseRef: 'integration' });
      assert.deepEqual(result.files, [...OWN_FILES].sort());
      assert.equal(result.evidence.baseRef, 'origin/integration');
      assert.equal(result.evidence.baseSha, originTip);
      // A two-dot diff against either base would have charged ci.yml.
      assert.ok(!result.files.includes('.github/workflows/ci.yml'));
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('honours a pinned base and head commit', () => {
    const { repo, originTip } = incidentRepo();
    try {
      const head = git(repo, 'rev-parse', 'HEAD');
      const result = computeBranchOwnTouchSet({ worktree: repo, baseRef: 'integration', baseSha: originTip, headSha: head });
      assert.equal(result.evidence.baseSha, originTip);
      assert.equal(result.evidence.headSha, head);
      assert.deepEqual(result.files, [...OWN_FILES].sort());
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('excludes base files the branch merged in', () => {
    const { repo } = incidentRepo();
    try {
      git(repo, 'merge', '-q', '--no-edit', 'origin/integration');
      const result = computeBranchOwnTouchSet({ worktree: repo, baseRef: 'integration' });
      assert.deepEqual(result.files, [...OWN_FILES].sort());
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('includes staged, unstaged, untracked and both sides of a rename', () => {
    const { repo } = incidentRepo();
    try {
      git(repo, 'mv', 'tools/merged-before.ts', 'tools/moved.ts');
      git(repo, 'commit', '-q', '-m', 'rename');
      writeFileSync(join(repo, 'README.md'), 'unstaged\n');
      writeFileSync(join(repo, 'staged.ts'), 'staged\n');
      git(repo, 'add', 'staged.ts');
      writeFileSync(join(repo, 'untracked.ts'), 'untracked\n');
      writeFileSync(join(repo, 'package-lock.json'), '{}\n');
      const { files } = computeBranchOwnTouchSet({ worktree: repo, baseRef: 'integration' });
      for (const path of ['README.md', 'staged.ts', 'untracked.ts', 'tools/moved.ts', 'tools/merged-before.ts']) {
        assert.ok(files.includes(path), `${path} missing from ${files.join(', ')}`);
      }
      assert.ok(!files.includes('package-lock.json'), 'ignored paths stay filtered');
      assert.ok(!files.includes('.github/workflows/ci.yml'));
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('throws rather than returning a partial set when the base does not resolve', () => {
    const { repo } = incidentRepo();
    try {
      assert.throws(() => computeBranchOwnTouchSet({ worktree: repo, baseRef: 'no-such-branch' }));
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('lets the picker offer an unrelated candidate and hold a real overlap', () => {
    const { repo } = incidentRepo();
    try {
      const { files } = computeBranchOwnTouchSet({ worktree: repo, baseRef: 'integration' });
      const inFlight: InFlightTouchSet[] = [{ id: 'HOK-3528', prNumber: 1921, files, source: 'actual' }];
      const plan: QueuePlan = { ...emptyPlan, availableNow: ['HOK-3527', 'HOK-3530'] };
      const candidates = new Map<string, readonly string[]>([
        ['HOK-3527', ['.github/workflows/ci.yml', 'shared/lib/unrelated.ts']],
        ['HOK-3530', [OWN_FILES[3]!]],
      ]);
      const result = selectLaunchSet(
        augmentPlanWithInFlight(plan, inFlight, candidates),
        [
          { id: 'HOK-3527', score: 2, touchSetKnown: true },
          { id: 'HOK-3530', score: 1, touchSetKnown: true },
        ],
        { freeSlots: 4, inFlight },
      );
      assert.deepEqual(result.launchNext, ['HOK-3527']);
      assert.deepEqual(result.held.map((held) => [held.id, held.reason]), [['HOK-3530', 'conflicts_with_in_flight']]);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  // HOK-3808: the task-work filter on the diff half. `--exclude-standard` was
  // dropped from `git ls-files --others` in favour of this explicit,
  // named rule — these cases prove the filter, not the git flag, is what
  // keeps gitignored noise out.
  it('drops an untracked mill-owned path and a gitignored non-mill path, keeps a tracked mill-owned path and a genuinely new file', () => {
    const { repo } = incidentRepo();
    try {
      writeFileSync(join(repo, '.gitignore'), 'node_modules/\n*.local\n');
      mkdirSync(join(repo, '.wavemill/context'), { recursive: true });
      // Untracked mill-owned: dropped.
      writeFileSync(join(repo, '.wavemill/context/invariant-index.md'), 'generated\n');
      // Gitignored, untracked, non-mill: dropped by the named `gitignored` rule.
      mkdirSync(join(repo, 'node_modules/leftpad'), { recursive: true });
      writeFileSync(join(repo, 'node_modules/leftpad/index.js'), 'noise\n');
      writeFileSync(join(repo, 'scratch.local'), 'noise\n');
      // Genuinely new, untracked, not ignored, not mill-owned: kept.
      mkdirSync(join(repo, 'src'), { recursive: true });
      writeFileSync(join(repo, 'src/brand-new.ts'), 'new work\n');
      // Tracked `.wavemill/*` path: kept (HOK-3503 rule 2).
      mkdirSync(join(repo, '.wavemill'), { recursive: true });
      writeFileSync(join(repo, '.wavemill', 'tracked-config.json'), '{}\n');
      git(repo, 'add', '.wavemill/tracked-config.json');
      git(repo, 'commit', '-q', '-m', 'track a .wavemill path on purpose');

      const { files } = computeBranchOwnTouchSet({ worktree: repo, baseRef: 'integration' });
      assert.ok(files.includes('src/brand-new.ts'), 'new untracked file should be kept');
      assert.ok(files.includes('.wavemill/tracked-config.json'), 'tracked .wavemill path should be kept');
      assert.ok(!files.includes('.wavemill/context/invariant-index.md'), 'untracked mill-owned path should be dropped');
      assert.ok(!files.some((f) => f.startsWith('node_modules/')), 'gitignored noise should stay filtered without --exclude-standard');
      assert.ok(!files.includes('scratch.local'), 'gitignored non-mill file should be dropped');
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe('computeInFlightTouchSet', () => {
  /** A task branch off `integration` with `diff` committed and the given feature-dir files. */
  function withTask(
    input: { diff?: string[]; featureFiles?: Record<string, string>; untrackedFiles?: Record<string, string> },
    check: (run: () => ReturnType<typeof computeInFlightTouchSet>) => void,
  ): void {
    const repo = mkdtempSync(join(tmpdir(), 'hok-3660-unit-'));
    const write = (file: string, text: string) => {
      mkdirSync(dirname(join(repo, file)), { recursive: true });
      writeFileSync(join(repo, file), text);
    };
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd: repo });
    try {
      git('init', '-q', '-b', 'integration');
      write('.gitignore', 'features/*/\n');
      for (const file of ['src/a.ts', 'src/c.ts', 'src/dir/one.ts', 'src/dir/two.ts', 'lib/x.sh']) write(file, 'base\n');
      git('add', '-A');
      git('commit', '-q', '-m', 'base');
      git('checkout', '-q', '-b', 'task');
      for (const file of input.diff ?? []) write(file, 'changed\n');
      if (input.diff?.length) {
        git('add', '-A');
        git('commit', '-q', '-m', 'work');
      }
      // On disk, untracked, never staged — a coder's not-yet-committed new file.
      for (const [name, text] of Object.entries(input.untrackedFiles ?? {})) write(name, text);
      for (const [name, text] of Object.entries(input.featureFiles ?? {})) write(`features/task/${name}`, text);
      check(() => computeInFlightTouchSet({ worktree: repo, featureDir: join(repo, 'features', 'task'), baseRef: 'integration' }));
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  }

  it('unions the declared scope with the branch diff', () => {
    withTask({
      diff: ['src/b.ts', 'src/c.ts'],
      featureFiles: { 'plan.md': '## Files to Modify\n- `src/a.ts`\n- `src/c.ts`\n' },
    }, (run) => {
      const result = run();
      assert.deepEqual(result.files, ['src/a.ts', 'src/b.ts', 'src/c.ts']);
      assert.deepEqual(result.declaredFiles, ['src/a.ts', 'src/c.ts']);
      assert.deepEqual(result.diffFiles, ['src/b.ts', 'src/c.ts']);
      assert.equal(result.declaredSource, 'contract');
    });
  });

  it('falls back to the packet prediction only when no file list is declared', () => {
    withTask({ featureFiles: { 'task-packet.md': 'Edit `src/a.ts`.\n' } }, (run) => {
      assert.deepEqual(run().files, ['src/a.ts']);
      assert.equal(run().declaredSource, 'prediction');
    });
    withTask({ featureFiles: { 'task-packet.md': 'Edit `src/a.ts`.\n', 'plan.md': '## Files to Modify\n- src/c.ts\n' } }, (run) => {
      assert.deepEqual(run().files, ['src/c.ts']);
    });
  });

  it('is empty, not an error, when the task names and changed nothing', () => {
    withTask({}, (run) => {
      assert.deepEqual(run().files, []);
      assert.equal(run().declaredSource, 'none');
    });
  });

  it('normalises declared entries, drops paths outside the repo, and drops a declared path that does not exist on disk', () => {
    withTask({
      featureFiles: { 'plan.md': '## Files to Modify\n- `./src/a.ts`\n- `src/a.ts`\n- `src/new.ts` (new)\n- `/etc/hosts.txt`\n- `../other/x.ts`\n- `package-lock.json`\n' },
    }, (run) => {
      // `src/new.ts` is declared but was never created in this fixture, so the
      // existence gate (aligned with touch-set-predictor.ts's `fileExists`,
      // HOK-3808) drops it: both sides now agree on a stray/not-yet-created token.
      assert.deepEqual(run().files, ['src/a.ts']);
    });
  });

  it('keeps a declared not-yet-created file once it exists on disk (untracked)', () => {
    withTask({
      featureFiles: { 'plan.md': '## Files to Modify\n- `src/a.ts`\n- `src/new.ts`\n' },
      untrackedFiles: { 'src/new.ts': 'new\n' },
    }, (run) => {
      assert.deepEqual(run().files, ['src/a.ts', 'src/new.ts']);
    });
  });

  it('covers the tracked files under a declared directory or glob', () => {
    withTask({ featureFiles: { 'plan.md': '## Files to Modify\n- `src/dir/`\n- `lib/*.sh`\n' } }, (run) => {
      const { files } = run();
      for (const file of ['src/dir/one.ts', 'src/dir/two.ts', 'lib/x.sh']) assert.ok(files.includes(file), file);
      assert.ok(!files.includes('src/a.ts'));
    });
  });

  it('throws when the diff cannot be computed, so the set reads as unknown', () => {
    withTask({ featureFiles: { 'plan.md': '## Files to Modify\n- src/a.ts\n' } }, () => {
      assert.throws(() => computeInFlightTouchSet({ worktree: join(tmpdir(), 'no-such-worktree'), featureDir: tmpdir(), baseRef: 'integration' }));
    });
  });
});
