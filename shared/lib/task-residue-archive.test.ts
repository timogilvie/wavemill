import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { archiveTaskResidue, findLatestResidueArchive, taskResidueFingerprint } from './task-residue-archive.ts';

// HOK-3160 unit coverage for the archive-then-reap residue helper.

function initRepo(dir: string): void {
  execFileSync('git', ['init', '-q', '-b', 'auto/integration', dir], { stdio: 'ignore' });
  execFileSync('git', ['-C', dir, 'config', 'user.email', 'test@example.com'], { stdio: 'ignore' });
  execFileSync('git', ['-C', dir, 'config', 'user.name', 'Test'], { stdio: 'ignore' });
  writeFileSync(join(dir, 'README.md'), 'seed\n');
  execFileSync('git', ['-C', dir, 'add', 'README.md'], { stdio: 'ignore' });
  execFileSync('git', ['-C', dir, 'commit', '-q', '-m', 'seed'], { stdio: 'ignore' });
}

test('archiveTaskResidue writes diff + untracked + index for a retired arm with dirty worktree', () => {
  const root = mkdtempSync(join(tmpdir(), 'archive-residue-dirty-'));
  try {
    initRepo(root);
    // Modify a tracked file and add an untracked file.
    writeFileSync(join(root, 'README.md'), 'seed\nedited\n');
    writeFileSync(join(root, 'scratch.txt'), 'notes-from-the-arm\n');
    const result = archiveTaskResidue({
      issue: 'HOK-3160_c',
      worktree: root,
      repoDir: root,
      branch: 'task/demo',
      baseBranch: 'auto/integration',
      prNumber: '101',
      now: () => '2026-10-05T12:00:00Z',
    });
    assert.equal(result.success, true);
    assert.equal(result.untrackedCount, 1);
    assert.equal(result.bundlePath, undefined, 'PR-bearing arm must not create a bundle');
    assert.ok(existsSync(result.diffPath), 'diff.patch must exist');
    const diff = readFileSync(result.diffPath, 'utf-8');
    assert.ok(diff.includes('edited'), 'diff must include tracked-file changes');
    const indexPath = join(result.archivePath, 'index.json');
    assert.ok(existsSync(indexPath), 'index.json must exist');
    const index = JSON.parse(readFileSync(indexPath, 'utf-8')) as { issue: string; untrackedCount: number; reason: string };
    assert.equal(index.issue, 'HOK-3160_c');
    assert.equal(index.untrackedCount, 1);
    assert.equal(index.reason, 'retired-arm-residue');
    const copied = join(result.archivePath, 'untracked', 'scratch.txt');
    assert.ok(existsSync(copied), 'untracked file must be copied');
    assert.equal(readFileSync(copied, 'utf-8'), 'notes-from-the-arm\n');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('archiveTaskResidue captures ignored mill-owned output from the shared path inventory', () => {
  const root = mkdtempSync(join(tmpdir(), 'archive-residue-owned-output-'));
  try {
    initRepo(root);
    writeFileSync(join(root, '.gitignore'), '.wavemill/task-size-estimates.jsonl\n.wavemill/evals/\n');
    execFileSync('git', ['-C', root, 'add', '.gitignore']);
    execFileSync('git', ['-C', root, 'commit', '-q', '-m', 'ignore mill runtime output']);
    const output = join(root, '.wavemill/task-size-estimates.jsonl');
    mkdirSync(join(root, '.wavemill'), { recursive: true });
    writeFileSync(output, 'owned estimate bytes\n');
    assert.equal(execFileSync('git', ['-C', root, 'status', '--porcelain'], { encoding: 'utf8' }), '');

    const result = archiveTaskResidue({
      issue: 'HOK-3636', worktree: root, repoDir: root,
      now: () => '2026-12-16T12:00:00Z',
    });

    assert.equal(result.success, true, result.failureReason);
    assert.equal(result.untrackedCount, 1);
    const archivedOutput = join(result.archivePath, 'untracked/.wavemill/task-size-estimates.jsonl');
    assert.equal(readFileSync(archivedOutput, 'utf8'), 'owned estimate bytes\n');
    assert.ok(result.residueFingerprint, 'the archived owned output participates in residue identity');
    const index = JSON.parse(readFileSync(join(result.archivePath, 'index.json'), 'utf8')) as { untrackedFiles: string[] };
    assert.ok(index.untrackedFiles.includes('.wavemill/task-size-estimates.jsonl'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('tracked mill-owned evidence participates in the residue snapshot fingerprint', () => {
  const root = mkdtempSync(join(tmpdir(), 'archive-residue-tracked-evidence-'));
  try {
    initRepo(root);
    writeFileSync(join(root, '.review-result.json'), '{"verdict":"ready"}\n');
    execFileSync('git', ['-C', root, 'add', '.review-result.json']);
    execFileSync('git', ['-C', root, 'commit', '-q', '-m', 'track review evidence']);
    writeFileSync(join(root, '.review-result.json'), '{"verdict":"not_ready"}\n');
    const options = {
      issue: 'HOK-3636', worktree: root, repoDir: root,
      now: () => '2026-12-16T12:00:00Z',
    };

    const archived = archiveTaskResidue(options);
    assert.equal(archived.success, true, archived.failureReason);
    assert.ok(archived.residueFingerprint, 'the tracked evidence snapshot is fingerprinted');
    assert.match(readFileSync(archived.diffPath, 'utf8'), /not_ready/, 'the tracked evidence bytes are archived');

    writeFileSync(join(root, '.review-result.json'), '{"verdict":"late_edit"}\n');
    assert.notEqual(
      taskResidueFingerprint(options),
      archived.residueFingerprint,
      'a tracked evidence edit after the snapshot changes the current fingerprint',
    );
    const later = archiveTaskResidue({ ...options, reuseUnchanged: true, now: () => '2026-12-16T12:01:00Z' });
    assert.equal(later.success, true, later.failureReason);
    assert.equal(later.reused, false, 'late tracked evidence bytes cannot reuse the earlier snapshot');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('archiveTaskResidue bundles unpublished commits for a PR-less arm', () => {
  const root = mkdtempSync(join(tmpdir(), 'archive-residue-prless-'));
  try {
    initRepo(root);
    // Create a branch with an unpublished commit.
    execFileSync('git', ['-C', root, 'checkout', '-q', '-b', 'task/demo'], { stdio: 'ignore' });
    writeFileSync(join(root, 'feature.txt'), 'local work\n');
    execFileSync('git', ['-C', root, 'add', 'feature.txt'], { stdio: 'ignore' });
    execFileSync('git', ['-C', root, 'commit', '-q', '-m', 'feature'], { stdio: 'ignore' });

    const result = archiveTaskResidue({
      issue: 'HOK-3160_pl',
      worktree: root,
      repoDir: root,
      branch: 'task/demo',
      baseBranch: 'auto/integration',
      prNumber: '',
      now: () => '2026-10-05T12:30:00Z',
    });
    assert.equal(result.success, true);
    assert.ok(result.bundlePath, 'PR-less arm must receive a bundle');
    assert.ok(existsSync(result.bundlePath!), 'bundle file must be on disk');
    const index = JSON.parse(readFileSync(join(result.archivePath, 'index.json'), 'utf-8')) as { hasBundle: boolean; reason: string };
    assert.equal(index.hasBundle, true);
    assert.equal(index.reason, 'pr-less-arm-residue');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('archiveTaskResidue bundles unique local commits for a merged PR arm', () => {
  const root = mkdtempSync(join(tmpdir(), 'archive-residue-merged-unique-'));
  try {
    initRepo(root);
    const prHead = execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf-8' }).trim();
    execFileSync('git', ['-C', root, 'checkout', '-q', '-b', 'task/demo'], { stdio: 'ignore' });
    writeFileSync(join(root, 'unique.txt'), 'local-only commit\n');
    execFileSync('git', ['-C', root, 'add', 'unique.txt'], { stdio: 'ignore' });
    execFileSync('git', ['-C', root, 'commit', '-q', '-m', 'local only'], { stdio: 'ignore' });
    const result = archiveTaskResidue({
      issue: 'HOK-3636', worktree: root, repoDir: root, branch: 'task/demo',
      baseBranch: 'auto/integration', prNumber: '1962', prHeadRef: prHead,
      now: () => '2026-12-15T12:00:00Z',
    });
    assert.equal(result.success, true, result.failureReason);
    assert.ok(result.bundlePath, 'merged PR arm must preserve unique local commits');
    const expectedRef = `refs/archive/wavemill/HOK-3636-${execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf-8' }).trim().slice(0, 8)}`;
    assert.equal(result.archiveRef, expectedRef);
    assert.equal(execFileSync('git', ['-C', root, 'rev-parse', expectedRef], { encoding: 'utf-8' }).trim(), execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf-8' }).trim());
    const index = JSON.parse(readFileSync(join(result.archivePath, 'index.json'), 'utf-8')) as { archiveRef: string };
    assert.equal(index.archiveRef, expectedRef);
    const refs = execFileSync('git', ['bundle', 'list-heads', result.bundlePath!], { encoding: 'utf-8' });
    assert.match(refs, /refs\/heads\/task\/demo/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('archiveTaskResidue fingerprints detached worktree HEAD after its branch ref is deleted', () => {
  const root = mkdtempSync(join(tmpdir(), 'archive-residue-detached-head-'));
  const worktree = join(root, 'task-worktree');
  try {
    initRepo(root);
    const baseHead = execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf-8' }).trim();
    execFileSync('git', ['-C', root, 'worktree', 'add', '-q', '-b', 'task/demo', worktree, baseHead], { stdio: 'ignore' });
    writeFileSync(join(worktree, 'unique.txt'), 'detached local commit\n');
    execFileSync('git', ['-C', worktree, 'add', 'unique.txt'], { stdio: 'ignore' });
    execFileSync('git', ['-C', worktree, 'commit', '-q', '-m', 'local only'], { stdio: 'ignore' });
    const localHead = execFileSync('git', ['-C', worktree, 'rev-parse', 'HEAD'], { encoding: 'utf-8' }).trim();
    execFileSync('git', ['-C', worktree, 'checkout', '-q', '--detach', 'HEAD'], { stdio: 'ignore' });
    execFileSync('git', ['-C', root, 'branch', '-D', 'task/demo'], { stdio: 'ignore' });

    const options = {
      issue: 'HOK-3636_detached', worktree, repoDir: root, branch: 'task/demo',
      baseBranch: 'auto/integration', prNumber: '1962', prHeadRef: baseHead,
      now: () => '2026-12-16T12:00:00Z',
    };
    assert.ok(taskResidueFingerprint(options), 'the detached worktree HEAD must fingerprint without its branch ref');
    const result = archiveTaskResidue(options);
    assert.equal(result.success, true, result.failureReason);
    assert.ok(result.residueFingerprint, 'the archived residue must have a stable fingerprint');
    assert.ok(result.bundlePath, 'the detached local commit must be preserved in the bundle');
    assert.ok(result.archiveRef, 'the detached local commit must have a durable archive ref');
    assert.equal(execFileSync('git', ['-C', root, 'rev-parse', result.archiveRef], { encoding: 'utf-8' }).trim(), localHead);
    assert.match(execFileSync('git', ['bundle', 'list-heads', result.bundlePath!], { encoding: 'utf-8' }), new RegExp(result.archiveRef));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('task residue fingerprint includes tracked mill-owned evidence bytes', () => {
  const root = mkdtempSync(join(tmpdir(), 'archive-residue-tracked-evidence-fingerprint-'));
  try {
    initRepo(root);
    const evidence = join(root, 'features', 'demo', '.review-result.json');
    mkdirSync(join(root, 'features', 'demo'), { recursive: true });
    writeFileSync(evidence, '{"verdict":"ready"}\n');
    execFileSync('git', ['-C', root, 'add', 'features/demo/.review-result.json'], { stdio: 'ignore' });
    execFileSync('git', ['-C', root, 'commit', '-q', '-m', 'track review evidence'], { stdio: 'ignore' });
    execFileSync('git', ['-C', root, 'checkout', '-q', '-b', 'task/demo'], { stdio: 'ignore' });
    writeFileSync(evidence, '{"verdict":"not_ready"}\n');

    const options = { issue: 'HOK-3636', worktree: root, repoDir: root, branch: 'task/demo', baseBranch: 'auto/integration' };
    const beforeLateWrite = taskResidueFingerprint(options);
    writeFileSync(evidence, '{"verdict":"ready","late":true}\n');
    const afterLateWrite = taskResidueFingerprint(options);

    assert.ok(beforeLateWrite);
    assert.ok(afterLateWrite);
    assert.notEqual(afterLateWrite, beforeLateWrite, 'the pre-reset fingerprint must detect changed tracked evidence');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('archiveTaskResidue bundles when an empty range lacks ancestry proof', () => {
  const root = mkdtempSync(join(tmpdir(), 'archive-residue-empty-range-unproven-'));
  try {
    initRepo(root);
    const prHead = execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf-8' }).trim();
    execFileSync('git', ['-C', root, 'checkout', '-q', '-b', 'task/demo'], { stdio: 'ignore' });
    writeFileSync(join(root, 'unique.txt'), 'local-only commit\n');
    execFileSync('git', ['-C', root, 'add', 'unique.txt'], { stdio: 'ignore' });
    execFileSync('git', ['-C', root, 'commit', '-q', '-m', 'local only'], { stdio: 'ignore' });
    const result = archiveTaskResidue({
      issue: 'HOK-3636_empty_range', worktree: root, repoDir: root, branch: 'task/demo',
      baseBranch: 'auto/integration', prNumber: '1962', prHeadRef: prHead,
      now: () => '2026-12-16T12:00:00Z',
      git(args, cwd) {
        if (args.includes('rev-list') && args.includes('--count')) return '0\n';
        if (args.includes('merge-base') && args.includes('--is-ancestor')) throw new Error('ancestry proof unavailable');
        return execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] });
      },
    });
    assert.equal(result.success, true, result.failureReason);
    assert.ok(result.bundlePath, 'unproven empty range must preserve the local head in a bundle');
    assert.ok(existsSync(result.bundlePath));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('archiveTaskResidue retains a PR-less arm when its required bundle fails', () => {
  const root = mkdtempSync(join(tmpdir(), 'archive-residue-bundle-failure-'));
  try {
    initRepo(root);
    execFileSync('git', ['-C', root, 'checkout', '-q', '-b', 'task/demo'], { stdio: 'ignore' });
    writeFileSync(join(root, 'feature.txt'), 'local work\n');
    execFileSync('git', ['-C', root, 'add', 'feature.txt'], { stdio: 'ignore' });
    execFileSync('git', ['-C', root, 'commit', '-q', '-m', 'feature'], { stdio: 'ignore' });

    const result = archiveTaskResidue({
      issue: 'HOK-3160_bundle_failure',
      worktree: root,
      repoDir: root,
      branch: 'task/demo',
      baseBranch: 'auto/integration',
      now: () => '2026-10-05T12:45:00Z',
      git(args, cwd) {
        if (args.includes('bundle')) throw new Error('simulated bundle failure');
        return execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] });
      },
    });
    assert.equal(result.success, false);
    assert.match(result.failureReason ?? '', /^archive_bundle_create_failed:/);
    assert.equal(result.archiveRef, undefined, 'a failed bundle must not report an archive ref');
    const archiveRefs = execFileSync('git', ['-C', root, 'for-each-ref', '--format=%(refname)', 'refs/archive/'], { encoding: 'utf-8' }).trim();
    assert.equal(archiveRefs, '', 'a failed bundle must not leave a durable archive ref behind');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('archiveTaskResidue reports failure for an absent worktree', () => {
  const root = mkdtempSync(join(tmpdir(), 'archive-residue-absent-'));
  try {
    initRepo(root);
    const result = archiveTaskResidue({
      issue: 'HOK-3160',
      worktree: join(root, 'does-not-exist'),
      repoDir: root,
      now: () => '2026-10-05T13:00:00Z',
    });
    assert.equal(result.success, false);
    assert.equal(result.failureReason, 'worktree_absent');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('archiveTaskResidue fails closed when an untracked file exceeds the capture limit', () => {
  const root = mkdtempSync(join(tmpdir(), 'archive-residue-oversized-'));
  try {
    initRepo(root);
    writeFileSync(join(root, 'oversized.bin'), Buffer.alloc(10 * 1024 * 1024 + 1));
    const result = archiveTaskResidue({
      issue: 'HOK-3528_c',
      worktree: root,
      repoDir: root,
      branch: 'task/demo',
      baseBranch: 'auto/integration',
      prNumber: '101',
      now: () => '2026-11-29T12:00:00Z',
    });
    assert.equal(result.success, false);
    assert.equal(result.failureReason, 'archive_untracked_copy_incomplete:oversized.bin');
    assert.ok(existsSync(join(root, 'oversized.bin')), 'the caller must retain the uncaptured file');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('archiveTaskResidue retains fail-closed when the archive directory cannot be written', () => {
  const root = mkdtempSync(join(tmpdir(), 'archive-residue-rdonly-'));
  try {
    initRepo(root);
    writeFileSync(join(root, 'scratch.txt'), 'x\n');
    // Pre-create .wavemill and make it read-only to block mkdir of subpaths.
    const wavemill = join(root, '.wavemill');
    mkdirSync(wavemill, { recursive: true });
    chmodSync(wavemill, 0o500);
    try {
      const result = archiveTaskResidue({
        issue: 'HOK-3160',
        worktree: root,
        repoDir: root,
        now: () => '2026-10-05T13:30:00Z',
      });
      assert.equal(result.success, false);
      assert.ok(result.failureReason?.startsWith('archive_mkdir_failed'), `expected mkdir failure, got ${result.failureReason}`);
    } finally {
      chmodSync(wavemill, 0o700);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('findLatestResidueArchive returns the newest timestamped directory', () => {
  const root = mkdtempSync(join(tmpdir(), 'archive-residue-latest-'));
  try {
    initRepo(root);
    const r1 = archiveTaskResidue({
      issue: 'HOK-3160',
      worktree: root,
      repoDir: root,
      now: () => '2026-10-05T10:00:00Z',
    });
    assert.equal(r1.success, true);
    const r2 = archiveTaskResidue({
      issue: 'HOK-3160',
      worktree: root,
      repoDir: root,
      now: () => '2026-10-05T11:00:00Z',
    });
    assert.equal(r2.success, true);
    const latest = findLatestResidueArchive(root, 'HOK-3160');
    assert.equal(latest, r2.archivePath);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('archiveTaskResidue fails closed when the tracked diff or untracked list cannot be read', () => {
  for (const [failing, reason] of [['diff', /^archive_diff_read_failed:/], ['ls-files', /^archive_untracked_list_failed:/]] as const) {
    const root = mkdtempSync(join(tmpdir(), 'archive-residue-read-failure-'));
    try {
      initRepo(root);
      writeFileSync(join(root, 'README.md'), 'seed\nedited\n');
      writeFileSync(join(root, 'notes.txt'), 'untracked\n');
      const result = archiveTaskResidue({
        issue: 'HOK-3528_read_failure',
        worktree: root,
        repoDir: root,
        prNumber: '101',
        now: () => '2026-11-29T13:00:00Z',
        git(args, cwd) {
          if (args.includes(failing)) throw new Error(`simulated ${failing} failure`);
          return execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] });
        },
      });
      assert.equal(result.success, false, `${failing} failure must not report a complete archive`);
      assert.match(result.failureReason ?? '', reason);
      assert.equal(readFileSync(join(root, 'README.md'), 'utf-8'), 'seed\nedited\n');
      assert.ok(existsSync(join(root, 'notes.txt')));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test('archiveTaskResidue keeps a binary tracked edit restorable from diff.patch', () => {
  const root = mkdtempSync(join(tmpdir(), 'archive-residue-binary-'));
  const restored = mkdtempSync(join(tmpdir(), 'archive-residue-binary-restore-'));
  try {
    initRepo(root);
    writeFileSync(join(root, 'blob.bin'), Buffer.from([0, 1, 2, 3, 0, 255]));
    execFileSync('git', ['-C', root, 'add', 'blob.bin'], { stdio: 'ignore' });
    execFileSync('git', ['-C', root, 'commit', '-q', '-m', 'blob'], { stdio: 'ignore' });
    execFileSync('git', ['clone', '-q', root, restored], { stdio: 'ignore' });
    const edited = Buffer.from([0, 9, 9, 9, 0, 254, 7]);
    writeFileSync(join(root, 'blob.bin'), edited);

    const result = archiveTaskResidue({
      issue: 'HOK-3528_binary',
      worktree: root,
      repoDir: root,
      prNumber: '101',
      now: () => '2026-11-29T13:05:00Z',
    });
    assert.equal(result.success, true);
    execFileSync('git', ['-C', restored, 'apply', result.diffPath], { stdio: 'ignore' });
    assert.deepEqual(readFileSync(join(restored, 'blob.bin')), edited, 'the archived patch must carry the binary bytes');
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(restored, { recursive: true, force: true });
  }
});

// HOK-3538: an unchanged retained arm reuses its newest complete archive.

function withRetainedArm(run: (arm: {
  root: string;
  archive: (overrides?: Partial<Parameters<typeof archiveTaskResidue>[0]>) => ReturnType<typeof archiveTaskResidue>;
}) => void): void {
  const tmp = mkdtempSync(join(tmpdir(), 'archive-residue-reuse-'));
  const repoDir = join(tmp, 'repo');
  const root = join(tmp, 'worktree');
  try {
    initRepo(repoDir);
    execFileSync('git', ['-C', repoDir, 'worktree', 'add', '-q', '-b', 'task/demo', root], { stdio: 'ignore' });
    writeFileSync(join(root, 'blob.bin'), Buffer.from([0, 1, 2]));
    execFileSync('git', ['-C', root, 'add', 'blob.bin']);
    execFileSync('git', ['-C', root, 'commit', '-q', '-m', 'unpublished']);
    writeFileSync(join(root, 'README.md'), 'seed\nedited\n');
    writeFileSync(join(root, 'new.txt'), 'hello');
    // A fixed clock also proves a new archive never lands in an existing directory.
    run({
      root,
      archive: (overrides = {}) => archiveTaskResidue({
        issue: 'HOK-3538_c', worktree: root, repoDir, branch: 'task/demo', baseBranch: 'auto/integration',
        reuseUnchanged: true, now: () => '2026-12-03T12:00:00.000Z', ...overrides,
      }),
    });
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

test('reuses across runtime marker churn but archives changed mill-owned telemetry', () => {
  withRetainedArm(({ root, archive }) => {
    const first = archive();
    assert.equal(first.success, true);
    assert.equal(first.reused, false);
    writeFileSync(join(root, 'new.txt'), 'hello');
    mkdirSync(join(root, 'features', 'demo'), { recursive: true });
    writeFileSync(join(root, 'features', 'demo', '.needs-attention'), '{}');
    assert.deepEqual(archive(), { ...first, reused: true }, 'runtime marker churn does not invalidate residue reuse');
    mkdirSync(join(root, '.wavemill'), { recursive: true });
    const telemetry = join(root, '.wavemill/task-size-estimates.jsonl');
    writeFileSync(telemetry, 'estimate v1\n');
    const changedOwnedFile = archive();
    assert.equal(changedOwnedFile.success, true);
    assert.equal(changedOwnedFile.reused, false, 'changed mill-owned telemetry requires a fresh archive');
    assert.equal(readFileSync(join(changedOwnedFile.archivePath, 'untracked/.wavemill/task-size-estimates.jsonl'), 'utf8'), 'estimate v1\n');
    writeFileSync(telemetry, 'estimate v2\n');
    const changedTelemetry = archive();
    assert.equal(changedTelemetry.success, true);
    assert.equal(changedTelemetry.reused, false, 'a later telemetry rewrite also requires a fresh archive');
    assert.equal(readFileSync(join(changedTelemetry.archivePath, 'untracked/.wavemill/task-size-estimates.jsonl'), 'utf8'), 'estimate v2\n');
    assert.deepEqual(archive(), { ...changedTelemetry, reused: true });
    // A caller that cleans the whole worktree does not opt in and gets a fresh copy.
    const fresh = archive({ reuseUnchanged: false });
    assert.equal(fresh.reused, false);
    assert.notEqual(fresh.archivePath, first.archivePath);
    assert.ok(existsSync(join(fresh.archivePath, 'untracked', 'features', 'demo', '.needs-attention')));
  });
});

test('archives again after any change to the residue, and never falls back to an older match', () => {
  withRetainedArm(({ root, archive }) => {
    const seen = new Set([archive().archivePath]);
    const changes: Array<[string, () => void]> = [
      ['tracked edit', () => writeFileSync(join(root, 'README.md'), 'seed\nedited again\n')],
      ['back to the first edit', () => writeFileSync(join(root, 'README.md'), 'seed\nedited\n')],
      ['binary edit', () => writeFileSync(join(root, 'blob.bin'), Buffer.from([0, 1, 3]))],
      ['same-length untracked bytes', () => writeFileSync(join(root, 'new.txt'), 'hellp')],
      ['untracked mode', () => chmodSync(join(root, 'new.txt'), 0o755)],
      ['new untracked file', () => writeFileSync(join(root, 'more.txt'), 'x')],
      ['head', () => execFileSync('git', ['-C', root, 'commit', '-q', '--allow-empty', '-m', 'late'])],
    ];
    for (const [label, change] of changes) {
      change();
      const next = archive();
      assert.equal(next.success, true, `${label}: ${next.failureReason}`);
      assert.equal(next.reused, false, label);
      assert.ok(!seen.has(next.archivePath), label);
      seen.add(next.archivePath);
      assert.equal(archive().archivePath, next.archivePath, `${label}: reused once archived`);
    }
  });
});

test('never reuses a damaged, incomplete or legacy archive', () => {
  const damage: Record<string, (archivePath: string) => void> = {
    'index missing': (path) => rmSync(join(path, 'index.json')),
    'index corrupt': (path) => writeFileSync(join(path, 'index.json'), '{'),
    'no fingerprint': (path) => {
      const index = JSON.parse(readFileSync(join(path, 'index.json'), 'utf-8'));
      delete index.fingerprint;
      writeFileSync(join(path, 'index.json'), JSON.stringify(index));
    },
    'diff truncated': (path) => writeFileSync(join(path, 'diff.patch'), ''),
    'untracked copy missing': (path) => rmSync(join(path, 'untracked', 'new.txt')),
    'bundle missing': (path) => rmSync(join(path, 'unpublished.bundle')),
    'bundle truncated': (path) => writeFileSync(join(path, 'unpublished.bundle'), ''),
  };
  withRetainedArm(({ archive }) => {
    for (const [label, apply] of Object.entries(damage)) {
      const before = archive();
      apply(before.archivePath);
      const after = archive();
      assert.equal(after.success, true, label);
      assert.equal(after.reused, false, label);
      assert.notEqual(after.archivePath, before.archivePath, label);
    }
  });
});

test('a worktree that changes during the capture leaves an archive that is never reused', () => {
  withRetainedArm(({ root, archive }) => {
    const first = archive({
      git: (args, cwd) => {
        const out = execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] });
        if (args.includes('bundle')) writeFileSync(join(root, 'new.txt'), 'late!');
        return out;
      },
    });
    assert.equal(first.success, true);
    writeFileSync(join(root, 'new.txt'), 'hello');
    assert.equal(archive().reused, false);
  });
});

test('an unreadable residue is never answered from an existing archive', () => {
  withRetainedArm(({ archive }) => {
    assert.equal(archive().success, true);
    const result = archive({
      git: (args, cwd) => {
        if (args.includes('diff')) throw new Error('unreadable');
        return execFileSync('git', args, { cwd, encoding: 'utf-8' });
      },
    });
    assert.equal(result.success, false);
    assert.equal(result.reused, false);
  });
});
