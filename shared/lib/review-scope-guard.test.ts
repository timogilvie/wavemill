import assert from 'node:assert/strict';
import { execSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import {
  REVIEW_SCOPE_GUARD_COMMITTED_REMEDY_MESSAGE,
  REVIEW_SCOPE_GUARD_NO_COMMIT_MESSAGE,
  REVIEW_SCOPE_GUARD_UNVERIFIED_MESSAGE,
  REVIEW_SCOPE_VIOLATION_CATEGORY,
  isScopeGuardFinding,
  ensureReviewScopeBaseline,
  readBaseline,
  validateReviewScope,
} from './review-scope-guard.ts';

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function git(repoDir: string, command: string): string {
  return execSync(`git ${command}`, {
    cwd: repoDir,
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function commitFile(repoDir: string, path: string, contents: string, message: string): string {
  const absPath = join(repoDir, path);
  mkdirSync(dirname(absPath), { recursive: true });
  writeFileSync(absPath, contents, 'utf-8');
  git(repoDir, `add ${shellQuote(path)}`);
  git(repoDir, `commit -m ${shellQuote(message)}`);
  return git(repoDir, 'rev-parse HEAD');
}

function makeRepo(): { repoDir: string; featureDir: string; baseCommit: string; cleanup: () => void } {
  const repoDir = mkdtempSync(join(tmpdir(), 'review-scope-guard-'));
  git(repoDir, 'init -b auto/integration');
  git(repoDir, 'config user.name "Test User"');
  git(repoDir, 'config user.email "test@example.com"');
  writeFileSync(join(repoDir, '.wavemill-config.json'), JSON.stringify({
    reviewMerge: { crossPrRevertCheck: { enabled: false } },
  }));
  const baseCommit = commitFile(repoDir, 'README.md', 'base\n', 'base');
  git(repoDir, 'checkout -b task/scope-guard');
  const featureDir = join(repoDir, 'features', 'scope-guard');
  mkdirSync(featureDir, { recursive: true });
  writeFileSync(join(featureDir, 'selected-task.json'), JSON.stringify({
    taskId: 'HOK-1',
    featureName: 'scope-guard',
    reviewBaseCommit: baseCommit,
  }));
  writeFileSync(join(featureDir, 'task-packet.md'), `# Task

## Files to Modify

- \`src/app.ts\`
- \`src/app.test.ts\`
`);
  return {
    repoDir,
    featureDir,
    baseCommit,
    cleanup: () => rmSync(repoDir, { recursive: true, force: true }),
  };
}

/**
 * A plain worktree: no features/ directory, no task packet, no baseline —
 * only git. `.wavemill-config.json` is committed on the integration branch so
 * it is neither untracked noise nor part of the task diff.
 */
function makeGitOnlyRepo(): { repoDir: string; cleanup: () => void } {
  const repoDir = mkdtempSync(join(tmpdir(), 'review-scope-guard-git-'));
  git(repoDir, 'init -b auto/integration');
  git(repoDir, 'config user.name "Test User"');
  git(repoDir, 'config user.email "test@example.com"');
  writeFileSync(join(repoDir, '.wavemill-config.json'), JSON.stringify({
    reviewMerge: { crossPrRevertCheck: { enabled: false } },
  }));
  git(repoDir, 'add .wavemill-config.json');
  commitFile(repoDir, 'README.md', 'base\n', 'base');
  return {
    repoDir,
    cleanup: () => rmSync(repoDir, { recursive: true, force: true }),
  };
}

function stageFile(repoDir: string, path: string, contents: string): void {
  const absPath = join(repoDir, path);
  mkdirSync(dirname(absPath), { recursive: true });
  writeFileSync(absPath, contents, 'utf-8');
  git(repoDir, `add ${shellQuote(path)}`);
}

test('validateReviewScope allows files in the original coding baseline', () => {
  const { repoDir, featureDir, baseCommit, cleanup } = makeRepo();
  try {
    commitFile(repoDir, 'src/app.ts', 'export const value = 1;\n', 'coding');

    const result = validateReviewScope({
      repoDir,
      featureDir,
      sinceCommit: baseCommit,
      writeBaseline: true,
    });

    assert.equal(result.ok, true);
    assert.deepEqual(result.baselinePaths, ['src/app.ts']);
  } finally {
    cleanup();
  }
});

test('validateReviewScope blocks later committed files outside baseline and declared scope', () => {
  const { repoDir, featureDir, baseCommit, cleanup } = makeRepo();
  try {
    commitFile(repoDir, 'src/app.ts', 'export const value = 1;\n', 'coding');
    validateReviewScope({ repoDir, featureDir, sinceCommit: baseCommit, writeBaseline: true });
    commitFile(repoDir, 'shared/lib/unrelated.ts', 'stale\n', 'bad review fix');

    const result = validateReviewScope({
      repoDir,
      featureDir,
      sinceCommit: baseCommit,
      writeBaseline: true,
    });

    assert.equal(result.ok, false);
    assert(result.findings.some((finding) => finding.path === 'shared/lib/unrelated.ts'));
  } finally {
    cleanup();
  }
});

test('validateReviewScope includes staged and working-tree changes before commit', () => {
  const { repoDir, featureDir, baseCommit, cleanup } = makeRepo();
  try {
    commitFile(repoDir, 'src/app.ts', 'export const value = 1;\n', 'coding');
    validateReviewScope({ repoDir, featureDir, sinceCommit: baseCommit, writeBaseline: true });
    mkdirSync(join(repoDir, 'shared/lib'), { recursive: true });
    writeFileSync(join(repoDir, 'shared/lib/unrelated.ts'), 'stale\n', 'utf-8');

    const result = validateReviewScope({
      repoDir,
      featureDir,
      sinceCommit: baseCommit,
      includeWorkingTree: true,
    });

    assert.equal(result.ok, false);
    assert(result.findings.some((finding) => finding.path === 'shared/lib/unrelated.ts'));
  } finally {
    cleanup();
  }
});

// ────────────────────────────────────────────────────────────────
// Git-derived scope (HOK-2887): no featureDir, no sinceCommit
// ────────────────────────────────────────────────────────────────

test('validateReviewScope evaluates git-derived scope with no featureDir and no sinceCommit', () => {
  const { repoDir, cleanup } = makeGitOnlyRepo();
  try {
    git(repoDir, 'checkout -b task/plain-scope');
    commitFile(repoDir, 'tools/observer.ts', 'export const a = 1;\n', 'task work');
    stageFile(repoDir, 'tools/observer.ts', 'export const a = 2;\n');

    const result = validateReviewScope({ repoDir, includeWorkingTree: true });

    assert.equal(result.status, 'pass');
    assert.equal(result.ok, true);
    assert.equal(result.featureDir, null);
    assert.deepEqual(result.taskPaths, ['tools/observer.ts']);
    assert.deepEqual(result.stagedPaths, ['tools/observer.ts']);
    assert.match(result.baselineSource, /^git merge-base auto\/integration \([0-9a-f]+\)$/);
  } finally {
    cleanup();
  }
});

test('validateReviewScope blocks stale staged overwrites of integration-only files before any commit', () => {
  const { repoDir, cleanup } = makeGitOnlyRepo();
  try {
    // Replay of 17d17fb5 (PR #1243): the task never touched workflow-router.ts;
    // it landed on auto/integration and was merged in. Staging a stale
    // overwrite must be refused while it is still only in the index.
    git(repoDir, 'checkout -b task/observer-work');
    commitFile(repoDir, 'tools/observer.ts', 'observer fix\n', 'Fix observer task file');

    git(repoDir, 'checkout auto/integration');
    commitFile(repoDir, 'shared/lib/workflow-router.ts', 'queue watchdog fix\n', 'Fix queue watchdog');

    git(repoDir, 'checkout task/observer-work');
    git(repoDir, 'merge auto/integration --no-edit');
    const headBefore = git(repoDir, 'rev-parse HEAD');
    stageFile(repoDir, 'shared/lib/workflow-router.ts', 'stale pre-watchdog contents\n');

    const result = validateReviewScope({ repoDir, includeWorkingTree: true });

    assert.equal(result.status, 'fail');
    assert.equal(result.ok, false);
    assert.equal(result.message, REVIEW_SCOPE_GUARD_NO_COMMIT_MESSAGE);
    assert.deepEqual(result.taskPaths, ['tools/observer.ts']);
    assert.deepEqual(result.outOfScopePaths, ['shared/lib/workflow-router.ts']);
    assert(result.findings.some((finding) =>
      finding.severity === 'blocker' && finding.path === 'shared/lib/workflow-router.ts'
      && finding.category === REVIEW_SCOPE_VIOLATION_CATEGORY));
    assert.equal(isScopeGuardFinding({ category: REVIEW_SCOPE_VIOLATION_CATEGORY, severity: 'blocker' }), true);
    assert.equal(isScopeGuardFinding(REVIEW_SCOPE_VIOLATION_CATEGORY), true);
    assert.equal(isScopeGuardFinding({ category: 'review-scope', severity: 'blocker' }), true);
    assert.equal(isScopeGuardFinding({ category: 'review-scope', severity: 'error' }), true);
    assert.equal(isScopeGuardFinding({ category: 'review-scope', severity: 'warning' }), false);
    // The violation was caught in the index — no commit was created.
    assert.equal(git(repoDir, 'rev-parse HEAD'), headBefore);

    // Unstage + revert the out-of-scope path, stage a task-scoped fix → pass.
    git(repoDir, 'reset shared/lib/workflow-router.ts');
    git(repoDir, 'checkout -- shared/lib/workflow-router.ts');
    stageFile(repoDir, 'tools/observer.ts', 'observer fix\nreview follow-up\n');

    const validResult = validateReviewScope({ repoDir, includeWorkingTree: true });
    assert.equal(validResult.status, 'pass');
    assert.deepEqual(validResult.stagedPaths, ['tools/observer.ts']);
  } finally {
    cleanup();
  }
});

test('validateReviewScope allows test companions and required registration files without a companion trick', () => {
  const { repoDir, cleanup } = makeGitOnlyRepo();
  try {
    commitFile(repoDir, 'tests/run-unit-tests.sh', '#!/bin/bash\n# runner\n', 'test runner');
    git(repoDir, 'checkout -b task/companions');
    commitFile(repoDir, 'shared/lib/foo.ts', 'export const foo = 1;\n', 'task work');
    stageFile(repoDir, 'shared/lib/foo.test.ts', 'import "./foo.ts";\n');
    stageFile(repoDir, 'tests/run-unit-tests.sh', '#!/bin/bash\n# runner\n# shared/lib/foo.test.ts\n');

    const result = validateReviewScope({ repoDir, includeWorkingTree: true });

    assert.equal(result.status, 'pass');
    // The test file is still a companion; the registration runner is now
    // admitted via REQUIRED_PATHS, not the companion allowlist.
    assert.deepEqual(result.allowedCompanionPaths, ['shared/lib/foo.test.ts']);
    assert(!result.outOfScopePaths.includes('tests/run-unit-tests.sh'));
  } finally {
    cleanup();
  }
});

test('validateReviewScope rejects test companions when the source is not in scope, but still allows required registration files', () => {
  const { repoDir, cleanup } = makeGitOnlyRepo();
  try {
    commitFile(repoDir, 'tests/run-unit-tests.sh', '#!/bin/bash\n# runner\n', 'test runner');
    git(repoDir, 'checkout -b task/no-companions');
    commitFile(repoDir, 'tools/observer.ts', 'export const a = 1;\n', 'task work');
    stageFile(repoDir, 'shared/lib/bar.test.ts', 'import "./bar.ts";\n');
    stageFile(repoDir, 'tests/run-unit-tests.sh', '#!/bin/bash\n# runner\n# shared/lib/bar.test.ts\n');

    const result = validateReviewScope({ repoDir, includeWorkingTree: true });

    assert.equal(result.status, 'fail');
    // The test companion is rejected because bar.ts is out of scope, but the
    // required registration file is admitted outright (HOK-3456).
    assert.deepEqual(result.outOfScopePaths, ['shared/lib/bar.test.ts']);
  } finally {
    cleanup();
  }
});

test('validateReviewScope rejects new unrelated staged files', () => {
  const { repoDir, cleanup } = makeGitOnlyRepo();
  try {
    git(repoDir, 'checkout -b task/unrelated');
    commitFile(repoDir, 'tools/observer.ts', 'export const a = 1;\n', 'task work');
    stageFile(repoDir, 'tools/unrelated.ts', 'export const b = 2;\n');

    const result = validateReviewScope({ repoDir, includeWorkingTree: true });

    assert.equal(result.status, 'fail');
    assert.deepEqual(result.outOfScopePaths, ['tools/unrelated.ts']);
  } finally {
    cleanup();
  }
});

test('validateReviewScope returns status error (never a pass) when git fails', () => {
  const { repoDir, cleanup } = makeGitOnlyRepo();
  try {
    git(repoDir, 'checkout -b task/git-failure');
    const failingRunner = (cmd: string): string => {
      if (cmd.includes('merge-base')) {
        throw new Error('fatal: Not a valid object name auto/integration');
      }
      return '';
    };

    const result = validateReviewScope({ repoDir, shellRunner: failingRunner });

    assert.equal(result.status, 'error');
    assert.equal(result.ok, false);
    assert.equal(result.message, REVIEW_SCOPE_GUARD_UNVERIFIED_MESSAGE);
    assert.equal(result.toolError?.commandClass, 'git-merge-base');
    assert.match(result.toolError?.stderr ?? '', /Not a valid object name/);
    assert.deepEqual(result.findings, []);
  } finally {
    cleanup();
  }
});

test('validateReviewScope fails closed on ambiguous staged paths', () => {
  const repoDir = mkdtempSync(join(tmpdir(), 'review-scope-guard-mock-'));
  try {
    writeFileSync(join(repoDir, '.wavemill-config.json'), JSON.stringify({
      reviewMerge: { crossPrRevertCheck: { enabled: false } },
    }));
    const mockRunner = (cmd: string): string => {
      if (cmd.includes('merge-base')) {
        return 'abc123\n';
      }
      if (cmd.includes('--cached --name-only -z')) {
        return 'tools/../observer.ts\0';
      }
      if (cmd.includes('--name-only -z')) {
        return 'tools/observer.ts\0';
      }
      if (cmd.includes('rev-parse --abbrev-ref')) {
        return 'main\n';
      }
      return '';
    };

    const result = validateReviewScope({ repoDir, shellRunner: mockRunner });

    assert.equal(result.status, 'error');
    assert.equal(result.toolError?.commandClass, 'git-path-normalization');
    assert.match(result.toolError?.stderr ?? '', /Ambiguous staged index path/);
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test('validateReviewScope still admits a packet-declared new file via declared scope', () => {
  const { repoDir, featureDir, cleanup } = makeRepo();
  try {
    // Commit the feature-dir artifacts and config so they are task paths, then
    // stage a brand-new file that only the task packet declares.
    git(repoDir, 'add .wavemill-config.json features');
    git(repoDir, 'commit -m "feature artifacts"');
    stageFile(repoDir, 'src/app.ts', 'export const value = 1;\n');

    const result = validateReviewScope({
      repoDir,
      featureDir,
      includeWorkingTree: true,
      writeBaseline: false,
    });

    assert.equal(result.status, 'pass');
    assert(result.declaredScope.includes('src/app.ts'));
  } finally {
    cleanup();
  }
});

test('validateReviewScope ignores reverts that live in the integration branch history itself', () => {
  // The cross-PR revert detector flags any branch whose HEAD matches the
  // pre-PR content of a recently merged PR — including branches that are
  // simply up to date with an integration branch that itself reverted the
  // PR. The guard must not block commits for reverts this branch did not
  // introduce.
  const repoDir = mkdtempSync(join(tmpdir(), 'review-scope-guard-revert-'));
  try {
    git(repoDir, 'init -b auto/integration');
    git(repoDir, 'config user.name "Test User"');
    git(repoDir, 'config user.email "test@example.com"');
    writeFileSync(join(repoDir, '.wavemill-config.json'), JSON.stringify({
      reviewMerge: { crossPrRevertCheck: { enabled: true } },
    }));
    git(repoDir, 'add .wavemill-config.json');
    commitFile(repoDir, 'lib/common.sh', 'original\n', 'base');

    // A PR merges into integration...
    git(repoDir, 'checkout -b fix/liveness');
    commitFile(repoDir, 'lib/common.sh', 'liveness fix\n', 'liveness fix');
    git(repoDir, 'checkout auto/integration');
    git(repoDir, 'merge --no-ff fix/liveness -m "Merge pull request #7 from test/fix-liveness"');
    // ...and integration itself later reverts it.
    commitFile(repoDir, 'lib/common.sh', 'original\n', 'revert: drop liveness fix');

    // A task branch off the current tip stages purely in-scope work.
    git(repoDir, 'checkout -b task/up-to-date');
    commitFile(repoDir, 'tools/observer.ts', 'export const a = 1;\n', 'task work');
    stageFile(repoDir, 'tools/observer.ts', 'export const a = 2;\n');

    const result = validateReviewScope({ repoDir, includeWorkingTree: true });

    assert.equal(result.status, 'pass');
    assert.deepEqual(result.crossPrReverts, []);
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

// ────────────────────────────────────────────────────────────────
// HOK-2913: missing baseline, remediation wording, PR lookup, baseline writer
// ────────────────────────────────────────────────────────────────

/** Delegate real commands to git while intercepting gh invocations. */
function makeGhInterceptingRunner(behavior: 'no-pr' | 'found'): (cmd: string, opts?: { encoding?: string; cwd?: string }) => string {
  return (cmd, opts) => {
    if (cmd.startsWith('gh ')) {
      if (behavior === 'found') {
        return JSON.stringify({ number: 42, title: 'A PR', body: 'body text' });
      }
      throw new Error('no pull requests found for branch "task/scope-guard"');
    }
    return execSync(cmd, { ...opts, encoding: 'utf-8', shell: '/bin/bash' }) as string;
  };
}

test('validateReviewScope passes with no baseline artifact and a clean index (committed task files are the scope)', () => {
  // REQ-F1: the branch's own committed deliverable must never be reported as
  // out-of-scope merely because the baseline artifact is absent.
  const { repoDir, cleanup } = makeGitOnlyRepo();
  try {
    git(repoDir, 'checkout -b task/deliverable');
    commitFile(repoDir, 'shared/lib/new-checker.ts', 'export const c = 1;\n', 'Add checker');
    commitFile(repoDir, 'package.json', '{"name":"x"}\n', 'Add deps');

    const result = validateReviewScope({ repoDir, includeWorkingTree: true });

    assert.equal(result.status, 'pass');
    assert.equal(result.baselineIsArtifact, false);
    assert.deepEqual(result.outOfScopePaths, []);
    assert.deepEqual(result.taskPaths.sort(), ['package.json', 'shared/lib/new-checker.ts']);
  } finally {
    cleanup();
  }
});

test('validateReviewScope gives committed-history violations a committed remedy, never "unstage"', () => {
  // REQ-F3: with a clean index, telling the operator to unstage is an
  // impossible instruction (HOK-2913).
  const { repoDir, featureDir, baseCommit, cleanup } = makeRepo();
  try {
    commitFile(repoDir, 'src/app.ts', 'export const value = 1;\n', 'coding');
    validateReviewScope({ repoDir, featureDir, sinceCommit: baseCommit, writeBaseline: true });
    commitFile(repoDir, 'shared/lib/unrelated.ts', 'stale\n', 'bad review fix');

    const result = validateReviewScope({
      repoDir,
      featureDir,
      sinceCommit: baseCommit,
      writeBaseline: true,
    });

    assert.equal(result.status, 'fail');
    const finding = result.findings.find((entry) => entry.path === 'shared/lib/unrelated.ts');
    assert.equal(finding?.observedIn, 'committed');
    assert.equal(result.message, REVIEW_SCOPE_GUARD_COMMITTED_REMEDY_MESSAGE);
    assert.ok(!result.message.includes('unstaged'), 'committed-only failures must not instruct unstaging');
  } finally {
    cleanup();
  }
});

test('validateReviewScope marks staged violations as staged and keeps the unstage remedy', () => {
  const { repoDir, cleanup } = makeGitOnlyRepo();
  try {
    git(repoDir, 'checkout -b task/staged-remedy');
    commitFile(repoDir, 'tools/observer.ts', 'export const a = 1;\n', 'task work');
    stageFile(repoDir, 'tools/unrelated.ts', 'export const b = 2;\n');

    const result = validateReviewScope({ repoDir, includeWorkingTree: true });

    assert.equal(result.status, 'fail');
    const finding = result.findings.find((entry) => entry.path === 'tools/unrelated.ts');
    assert.equal(finding?.observedIn, 'staged');
    assert.equal(result.message, REVIEW_SCOPE_GUARD_NO_COMMIT_MESSAGE);
  } finally {
    cleanup();
  }
});

test('validateReviewScope reports prLookup none as a distinct non-blocking outcome', () => {
  // REQ-F5: "no PR found" must be classified, not folded into the blocking
  // path or leaked as noise.
  const { repoDir, cleanup } = makeGitOnlyRepo();
  try {
    git(repoDir, 'checkout -b task/scope-guard');
    commitFile(repoDir, 'tools/observer.ts', 'export const a = 1;\n', 'task work');

    const result = validateReviewScope({
      repoDir,
      includeWorkingTree: true,
      shellRunner: makeGhInterceptingRunner('no-pr'),
    });

    assert.equal(result.status, 'pass');
    assert.equal(result.prLookup, 'none');
    assert.equal(result.prNumber, null);
  } finally {
    cleanup();
  }
});

test('validateReviewScope reports prLookup found with the PR number', () => {
  const { repoDir, cleanup } = makeGitOnlyRepo();
  try {
    git(repoDir, 'checkout -b task/scope-guard-pr');
    commitFile(repoDir, 'tools/observer.ts', 'export const a = 1;\n', 'task work');

    const result = validateReviewScope({
      repoDir,
      includeWorkingTree: true,
      shellRunner: makeGhInterceptingRunner('found'),
    });

    assert.equal(result.status, 'pass');
    assert.equal(result.prLookup, 'found');
    assert.equal(result.prNumber, 42);
  } finally {
    cleanup();
  }
});

test('ensureReviewScopeBaseline creates the artifact from merge-base and never regenerates it', () => {
  // REQ-F2: the coding→review handoff materializes the baseline; later calls
  // (e.g. review relaunches after review-fix commits) keep the original.
  const { repoDir, cleanup } = makeGitOnlyRepo();
  try {
    git(repoDir, 'checkout -b task/baseline-writer');
    commitFile(repoDir, 'shared/lib/new-checker.ts', 'export const c = 1;\n', 'Add checker');
    const featureDir = join(repoDir, 'features', 'baseline-writer');
    mkdirSync(featureDir, { recursive: true });

    const first = ensureReviewScopeBaseline({ repoDir, featureDir });
    assert.equal(first.created, true);
    assert.deepEqual(first.baseline.paths, ['shared/lib/new-checker.ts']);
    assert.ok(existsSync(first.baselinePath));

    // A later (review-fix) commit must not widen the recorded scope.
    commitFile(repoDir, 'tools/review-fix.ts', 'export const r = 1;\n', 'review fix');
    const second = ensureReviewScopeBaseline({ repoDir, featureDir });
    assert.equal(second.created, false);
    assert.deepEqual(second.baseline.paths, ['shared/lib/new-checker.ts']);

    const onDisk = JSON.parse(readFileSync(first.baselinePath, 'utf-8')) as { paths: string[] };
    assert.deepEqual(onDisk.paths, ['shared/lib/new-checker.ts']);
  } finally {
    cleanup();
  }
});

test('ensureReviewScopeBaseline records launch-base provenance for an explicit launch base', () => {
  const { repoDir, cleanup } = makeGitOnlyRepo();
  try {
    git(repoDir, 'checkout -b task/launch-base');
    const launchBase = git(repoDir, 'rev-parse HEAD');
    commitFile(repoDir, 'shared/lib/new-checker.ts', 'export const c = 1;\n', 'Add checker');
    const featureDir = join(repoDir, 'features', 'launch-base');
    mkdirSync(featureDir, { recursive: true });

    const result = ensureReviewScopeBaseline({
      repoDir,
      featureDir,
      sinceCommit: launchBase,
      sinceCommitSource: 'launch-base',
    });

    assert.equal(result.baseline.sinceCommit, launchBase);
    assert.equal(result.baseline.provenance, 'launch-base');
    assert.equal(result.baseline.baseRef, launchBase);
    assert.deepEqual(result.baseline.paths, ['shared/lib/new-checker.ts']);
  } finally {
    cleanup();
  }
});

test('ensureReviewScopeBaseline fails closed when launch base does not resolve', () => {
  const { repoDir, cleanup } = makeGitOnlyRepo();
  try {
    git(repoDir, 'checkout -b task/missing-launch-base');
    commitFile(repoDir, 'shared/lib/new-checker.ts', 'export const c = 1;\n', 'Add checker');
    const featureDir = join(repoDir, 'features', 'missing-launch-base');
    mkdirSync(featureDir, { recursive: true });

    assert.throws(
      () => ensureReviewScopeBaseline({
        repoDir,
        featureDir,
        sinceCommit: 'deadbee',
        sinceCommitSource: 'launch-base',
      }),
      /recorded launch base deadbee could not be resolved.*refusing to widen scope/,
    );
  } finally {
    cleanup();
  }
});

test('ensureReviewScopeBaseline fails closed when launch base is not an ancestor of head', () => {
  const { repoDir, cleanup } = makeGitOnlyRepo();
  try {
    git(repoDir, 'checkout -b unrelated-base');
    const unrelatedBase = commitFile(repoDir, 'side.txt', 'side\n', 'side');
    git(repoDir, 'checkout auto/integration');
    git(repoDir, 'checkout -b task/non-ancestor-launch-base');
    commitFile(repoDir, 'shared/lib/new-checker.ts', 'export const c = 1;\n', 'Add checker');
    const featureDir = join(repoDir, 'features', 'non-ancestor-launch-base');
    mkdirSync(featureDir, { recursive: true });

    assert.throws(
      () => ensureReviewScopeBaseline({
        repoDir,
        featureDir,
        sinceCommit: unrelatedBase,
        sinceCommitSource: 'launch-base',
      }),
      /recorded launch base [0-9a-f]+ is not an ancestor of HEAD.*refusing to widen scope/,
    );
  } finally {
    cleanup();
  }
});

test('ensureReviewScopeBaseline prefers origin integration when local integration is stale', () => {
  const { repoDir, cleanup } = makeGitOnlyRepo();
  try {
    const staleLocalIntegration = git(repoDir, 'rev-parse auto/integration');
    commitFile(repoDir, 'shared/lib/inherited.ts', 'inherited\n', 'integration work');
    const launchBase = git(repoDir, 'rev-parse HEAD');
    git(repoDir, `update-ref refs/remotes/origin/auto/integration ${launchBase}`);
    git(repoDir, `checkout -b task/stale-local ${launchBase}`);
    git(repoDir, `update-ref refs/heads/auto/integration ${staleLocalIntegration}`);
    commitFile(repoDir, 'shared/lib/task-owned.ts', 'task\n', 'task work');
    const featureDir = join(repoDir, 'features', 'stale-local');
    mkdirSync(featureDir, { recursive: true });

    const result = ensureReviewScopeBaseline({ repoDir, featureDir });

    assert.equal(result.baseline.provenance, 'remote-merge-base');
    assert.equal(result.baseline.baseRef, 'origin/auto/integration');
    assert.equal(result.baseline.sinceCommit, launchBase);
    assert.deepEqual(result.baseline.paths, ['shared/lib/task-owned.ts']);
  } finally {
    cleanup();
  }
});

test('readBaseline accepts old and new artifact shapes', () => {
  const repoDir = mkdtempSync(join(tmpdir(), 'review-scope-baseline-shape-'));
  try {
    const oldPath = join(repoDir, 'old.json');
    writeFileSync(oldPath, JSON.stringify({
      version: 1,
      createdAt: '',
      source: 'legacy',
      sinceCommit: 'abc1234',
      headRef: 'HEAD',
      paths: ['b.ts', 'a.ts'],
    }));
    const oldBaseline = readBaseline(oldPath);
    assert.deepEqual(oldBaseline?.paths, ['a.ts', 'b.ts']);
    assert.equal(oldBaseline?.provenance, undefined);

    const newPath = join(repoDir, 'new.json');
    writeFileSync(newPath, JSON.stringify({
      version: 1,
      createdAt: '',
      source: 'new',
      sinceCommit: 'def5678',
      headRef: 'HEAD',
      paths: ['a.ts'],
      provenance: 'launch-base',
      baseRef: 'def5678',
    }));
    const newBaseline = readBaseline(newPath);
    assert.equal(newBaseline?.provenance, 'launch-base');
    assert.equal(newBaseline?.baseRef, 'def5678');
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test('write-review-scope-baseline CLI materializes the artifact for the mill handoff', () => {
  const { repoDir, cleanup } = makeGitOnlyRepo();
  try {
    git(repoDir, 'checkout -b task/cli-baseline');
    commitFile(repoDir, 'shared/lib/new-checker.ts', 'export const c = 1;\n', 'Add checker');
    const featureDir = join(repoDir, 'features', 'cli-baseline');
    mkdirSync(featureDir, { recursive: true });

    const result = spawnSync(
      process.execPath,
      [
        join(process.cwd(), 'tools', 'write-review-scope-baseline.ts'),
        '--repo-dir', repoDir,
        '--feature-dir', featureDir,
      ],
      { encoding: 'utf-8' },
    );

    assert.equal(result.status, 0, `expected exit 0, got ${result.status}: ${result.stdout}\n${result.stderr}`);
    assert.ok(existsSync(join(featureDir, '.review-scope-baseline.json')));
    assert.match(result.stdout, /Provenance: /);
  } finally {
    cleanup();
  }
});

// ────────────────────────────────────────────────────────────────
// HOK-3091 — base-tip normalization: a branch behind base must not fail
// scope, deletion-budget, or committed-entry checks just because the caller
// passed the base *tip* as baseRef.
// ────────────────────────────────────────────────────────────────

test('validateReviewScope does not flag base-added files when the branch is behind base and baseRef is the base tip', () => {
  const { repoDir, cleanup } = makeGitOnlyRepo();
  try {
    // Task branch cut BEFORE the base advances.
    git(repoDir, 'checkout -b task/behind-base auto/integration');
    const branchPoint = git(repoDir, 'rev-parse HEAD');
    // Base advances with a bunch of files that the branch will never touch.
    git(repoDir, 'checkout auto/integration');
    for (const name of ['a', 'b', 'c', 'd']) {
      commitFile(repoDir, `docs/${name}.md`, `${name}\n`, `add doc ${name}`);
    }
    const baseTip = git(repoDir, 'rev-parse auto/integration');

    // Branch adds a single in-scope file.
    git(repoDir, `checkout task/behind-base`);
    commitFile(repoDir, 'tools/one.ts', 'export const x = 1;\n', 'branch work');

    const result = validateReviewScope({
      repoDir,
      baseRef: baseTip,
      writeBaseline: false,
    });

    // Base-added docs/*.md must not appear in outOfScopePaths, deletion-budget
    // findings, or committed-entry violations.
    assert.equal(result.status, 'pass', JSON.stringify(result.findings));
    assert.deepEqual(result.outOfScopePaths, []);
    assert.equal(
      result.findings.filter((f) => f.category === 'deletion-budget').length,
      0,
    );
    assert.deepEqual(result.taskPaths, ['tools/one.ts']);
    // Guard silences the raw baseRef through merge-base normalization, so the
    // computed base is the branch point (baseSha at merge-base(baseTip, HEAD)).
    assert.notEqual(baseTip, branchPoint);
  } finally {
    cleanup();
  }
});

// ────────────────────────────────────────────────────────────────
// HOK-3119 — a launch-base baseline must advance past a base merge, or every
// file inherited with the merge blocks every later review-fix commit.
// ────────────────────────────────────────────────────────────────

/**
 * Launch at A with a launch-base baseline; the base then advances to B with
 * two unrelated files and the task branch merges B. `publishRemote: false`
 * leaves no origin ref at all, so only the (local) integration branch knows B.
 */
function makeBaseMergedRepo(options: { publishRemote?: boolean } = {}): {
  repoDir: string;
  featureDir: string;
  launchBase: string;
  advancedBase: string;
  cleanup: () => void;
} {
  const publishRemote = options.publishRemote ?? true;
  const { repoDir, cleanup } = makeGitOnlyRepo();
  const launchBase = git(repoDir, 'rev-parse HEAD');
  if (publishRemote) {
    git(repoDir, `update-ref refs/remotes/origin/auto/integration ${launchBase}`);
  }
  git(repoDir, 'checkout -b task/base-merged');
  commitFile(repoDir, 'src/task.ts', 'export const task = 1;\n', 'task work');
  const featureDir = join(repoDir, 'features', 'base-merged');
  mkdirSync(featureDir, { recursive: true });
  const handoff = ensureReviewScopeBaseline({
    repoDir,
    featureDir,
    sinceCommit: launchBase,
    sinceCommitSource: 'launch-base',
  });
  assert.equal(handoff.baseline.provenance, 'launch-base');
  assert.deepEqual(handoff.baseline.paths, ['src/task.ts']);

  git(repoDir, 'checkout auto/integration');
  commitFile(repoDir, 'docs/inherited.md', 'inherited\n', 'other PR: docs');
  const advancedBase = commitFile(repoDir, 'tools/other.ts', 'export const other = 1;\n', 'other PR: tool');
  if (publishRemote) {
    git(repoDir, `update-ref refs/remotes/origin/auto/integration ${advancedBase}`);
  }
  git(repoDir, 'checkout task/base-merged');
  git(repoDir, 'merge --no-ff --no-edit auto/integration');
  return { repoDir, featureDir, launchBase, advancedBase, cleanup };
}

test('validateReviewScope advances a launch-base baseline past a base merge (HOK-3119)', () => {
  const { repoDir, featureDir, launchBase, advancedBase, cleanup } = makeBaseMergedRepo();
  try {
    commitFile(repoDir, 'src/task.ts', 'export const task = 2;\n', 'review fix');

    const result = validateReviewScope({ repoDir, featureDir, writeBaseline: false });

    assert.equal(result.status, 'pass', JSON.stringify(result.findings));
    assert.deepEqual(result.outOfScopePaths, []);
    assert.equal(
      result.baselineSource,
      `launch-base ${launchBase.slice(0, 8)} advanced to remote merge-base ${advancedBase.slice(0, 8)}`,
    );
    assert.deepEqual(result.baselinePaths, ['src/task.ts']);
    // Read-side only: the recorded artifact is untouched.
    assert.equal(readBaseline(join(featureDir, '.review-scope-baseline.json'))?.sinceCommit, launchBase);
  } finally {
    cleanup();
  }
});

test('validateReviewScope never advances a launch-base baseline from a local integration ref', () => {
  // HOK-3037: only the local branch knows the advanced base, so the recorded
  // launch base stands and the inherited files remain out of scope.
  const { repoDir, featureDir, cleanup } = makeBaseMergedRepo({ publishRemote: false });
  try {
    commitFile(repoDir, 'src/task.ts', 'export const task = 2;\n', 'review fix');

    const result = validateReviewScope({ repoDir, featureDir, writeBaseline: false });

    assert.equal(result.status, 'fail');
    assert.doesNotMatch(result.baselineSource, /advanced/);
    assert.deepEqual(result.outOfScopePaths, ['docs/inherited.md', 'tools/other.ts']);
  } finally {
    cleanup();
  }
});

test('validateReviewScope still flags a task commit that reverts base content after advancing', () => {
  const { repoDir, featureDir, cleanup } = makeBaseMergedRepo();
  try {
    git(repoDir, 'rm -q docs/inherited.md');
    git(repoDir, `commit -m ${shellQuote('drop inherited doc')}`);

    const result = validateReviewScope({ repoDir, featureDir, writeBaseline: false });

    assert.match(result.baselineSource, /^launch-base [0-9a-f]+ advanced to remote merge-base [0-9a-f]+$/);
    assert.equal(result.status, 'fail');
    assert.deepEqual(result.outOfScopePaths, ['docs/inherited.md']);
  } finally {
    cleanup();
  }
});

test('validateReviewScope never advances to a merge base that is not an ancestor of HEAD', () => {
  const { repoDir, featureDir, launchBase, cleanup } = makeBaseMergedRepo();
  try {
    git(repoDir, `checkout -q -b side ${launchBase}`);
    const nonAncestor = commitFile(repoDir, 'side.txt', 'side\n', 'side');
    git(repoDir, 'checkout -q task/base-merged');

    // Defensive path: a merge-base answer that descends from the launch base
    // but is not an ancestor of HEAD must never become the effective base.
    const shellRunner = (cmd: string, opts?: { cwd?: string }): string => {
      if (cmd === `git merge-base 'origin/auto/integration' 'HEAD'`) {
        return `${nonAncestor}\n`;
      }
      return execSync(cmd, { cwd: opts?.cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] });
    };
    const result = validateReviewScope({ repoDir, featureDir, writeBaseline: false, shellRunner });

    assert.doesNotMatch(result.baselineSource, /advanced/);
    assert.equal(result.status, 'fail');
    assert.ok(result.outOfScopePaths.includes('docs/inherited.md'));
  } finally {
    cleanup();
  }
});

test('ensureReviewScopeBaseline refresh rewrites an advanced baseline and keeps history', () => {
  const { repoDir, featureDir, launchBase, advancedBase, cleanup } = makeBaseMergedRepo();
  try {
    const kept = ensureReviewScopeBaseline({ repoDir, featureDir });
    assert.equal(kept.refreshed, false);
    assert.equal(kept.baseline.sinceCommit, launchBase);

    const refreshed = ensureReviewScopeBaseline({ repoDir, featureDir, refresh: true });
    assert.equal(refreshed.created, false);
    assert.equal(refreshed.refreshed, true);
    assert.equal(refreshed.baseline.sinceCommit, advancedBase);
    assert.equal(refreshed.baseline.provenance, 'remote-merge-base');
    assert.equal(refreshed.baseline.baseRef, 'origin/auto/integration');
    assert.deepEqual(refreshed.baseline.paths, ['src/task.ts']);
    assert.equal(readBaseline(refreshed.baselinePath)?.sinceCommit, advancedBase);

    const history = readFileSync(join(featureDir, '.review-scope-baseline.history.jsonl'), 'utf-8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { baseline: { sinceCommit: string; provenance: string } });
    assert.equal(history.length, 1);
    assert.equal(history[0].baseline.sinceCommit, launchBase);
    assert.equal(history[0].baseline.provenance, 'launch-base');

    // Already at the live merge base: a second refresh is a no-op.
    const again = ensureReviewScopeBaseline({ repoDir, featureDir, refresh: true });
    assert.equal(again.refreshed, false);
  } finally {
    cleanup();
  }
});

// ────────────────────────────────────────────────────────────────
// Required paths (HOK-3456)
// ────────────────────────────────────────────────────────────────

function writeCiYml(repoDir: string, journeyNames: string[]): void {
  const matrix = journeyNames.map((name) => ` ${name}`).join(',');
  // allow-template-curly: GitHub Actions matrix expression in test fixture.
  const matrixExpr = '${{ matrix.journey }}';
  const path = join(repoDir, '.github', 'workflows', 'ci.yml');
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(
    path,
    `name: CI\n\n` +
    `on:\n  push:\n\n` +
    `jobs:\n` +
    `  journeys:\n` +
    `    name: Golden Journey (${matrixExpr})\n` +
    `    strategy:\n` +
    `      matrix:\n` +
    `        journey: [${matrix}]\n` +
    `    steps:\n` +
    `      - run: echo ${matrixExpr}\n`,
    'utf-8',
  );
}

/**
 * Create a repo like {@link makeRepo} but with additional files committed on
 * the integration branch before the task branch point, so the baseline can
 * include them and structural diff checks have a base version to compare.
 */
function makeRepoWithBaseFiles(
  extraFiles: Record<string, string> | ((repoDir: string) => void),
): {
  repoDir: string;
  featureDir: string;
  baseCommit: string;
  cleanup: () => void;
} {
  const { repoDir, featureDir, cleanup } = makeRepo();
  git(repoDir, 'checkout auto/integration');
  if (typeof extraFiles === 'function') {
    extraFiles(repoDir);
  } else {
    for (const [path, contents] of Object.entries(extraFiles)) {
      const absPath = join(repoDir, path);
      mkdirSync(dirname(absPath), { recursive: true });
      writeFileSync(absPath, contents, 'utf-8');
    }
  }
  git(repoDir, 'add -A');
  git(repoDir, 'commit -m "base required files"');
  const baseCommit = git(repoDir, 'rev-parse HEAD');
  git(repoDir, `checkout -B task/scope-guard ${baseCommit}`);
  writeFileSync(join(featureDir, 'selected-task.json'), JSON.stringify({
    taskId: 'HOK-1',
    featureName: 'scope-guard',
    reviewBaseCommit: baseCommit,
  }));
  return { repoDir, featureDir, baseCommit, cleanup };
}

test('validateReviewScope allows required test-registration files without a test companion', () => {
  const { repoDir, featureDir, baseCommit, cleanup } = makeRepo();
  try {
    commitFile(repoDir, 'src/app.ts', 'export const value = 1;\n', 'coding');
    stageFile(repoDir, 'tests/run-unit-tests.sh', '#!/bin/bash\n# new test registration\n');

    const result = validateReviewScope({
      repoDir,
      featureDir,
      sinceCommit: baseCommit,
      includeWorkingTree: true,
      writeBaseline: true,
    });

    assert.equal(result.status, 'pass');
    assert(!result.outOfScopePaths.includes('tests/run-unit-tests.sh'));
  } finally {
    cleanup();
  }
});

test('validateReviewScope allows required journey and fixture paths without a companion', () => {
  const { repoDir, featureDir, baseCommit, cleanup } = makeRepo();
  try {
    commitFile(repoDir, 'src/app.ts', 'export const value = 1;\n', 'coding');
    stageFile(repoDir, 'tests/journeys/new-required.journey.sh', '#!/bin/bash\n');
    stageFile(repoDir, 'tests/fakes/new-fake.sh', '#!/bin/bash\n');
    stageFile(repoDir, 'tests/fixtures/incident-replay/real/new-required.json', '{}\n');

    const result = validateReviewScope({
      repoDir,
      featureDir,
      sinceCommit: baseCommit,
      includeWorkingTree: true,
      writeBaseline: true,
    });

    assert.equal(result.status, 'pass');
    assert.deepEqual(result.outOfScopePaths, []);
  } finally {
    cleanup();
  }
});

test('validateReviewScope still rejects unrelated files when required files are also changed', () => {
  const { repoDir, featureDir, baseCommit, cleanup } = makeRepo();
  try {
    commitFile(repoDir, 'src/app.ts', 'export const value = 1;\n', 'coding');
    stageFile(repoDir, 'tests/run-unit-tests.sh', '#!/bin/bash\n# new test registration\n');
    stageFile(repoDir, 'src/unrelated.ts', 'export const nope = 1;\n');

    const result = validateReviewScope({
      repoDir,
      featureDir,
      sinceCommit: baseCommit,
      includeWorkingTree: true,
      writeBaseline: true,
    });

    assert.equal(result.status, 'fail');
    assert.deepEqual(result.outOfScopePaths, ['src/unrelated.ts']);
  } finally {
    cleanup();
  }
});

test('validateReviewScope allows ci.yml changes that only add journey matrix entries', () => {
  const { repoDir, featureDir, baseCommit, cleanup } = makeRepoWithBaseFiles((repoDir) => {
    writeCiYml(repoDir, ['happy-path']);
  });
  try {
    commitFile(repoDir, 'src/app.ts', 'export const value = 1;\n', 'coding');
    writeCiYml(repoDir, ['happy-path', 'required-files-review-scope']);
    git(repoDir, 'add .github/workflows/ci.yml');
    git(repoDir, 'commit -m "add journey to matrix"');

    const result = validateReviewScope({
      repoDir,
      featureDir,
      sinceCommit: baseCommit,
      writeBaseline: true,
    });

    assert.equal(result.status, 'pass');
    assert(!result.outOfScopePaths.includes('.github/workflows/ci.yml'));
  } finally {
    cleanup();
  }
});

test('validateReviewScope rejects ci.yml edits outside the journey matrix', () => {
  const { repoDir, featureDir, baseCommit, cleanup } = makeRepoWithBaseFiles({
    '.github/workflows/ci.yml': '',
  });
  try {
    writeCiYml(repoDir, ['happy-path']);
    git(repoDir, 'add .github/workflows/ci.yml');
    git(repoDir, 'commit -m "base ci.yml"');
    commitFile(repoDir, 'src/app.ts', 'export const value = 1;\n', 'coding');
    // allow-template-curly: GitHub Actions matrix expression in test fixture.
    const matrixExpr = '${{ matrix.journey }}';
    writeFileSync(
      join(repoDir, '.github', 'workflows', 'ci.yml'),
      `name: CI\n\n` +
      `on:\n  push:\n  pull_request:\n\n` +
      `jobs:\n` +
      `  journeys:\n` +
      `    name: Golden Journey (${matrixExpr})\n` +
      `    strategy:\n` +
      `      matrix:\n` +
      `        journey: [ happy-path ]\n` +
      `    steps:\n` +
      `      - run: echo ${matrixExpr}\n`,
      'utf-8',
    );
    git(repoDir, 'add .github/workflows/ci.yml');
    git(repoDir, 'commit -m "edit ci.yml outside matrix"');

    const result = validateReviewScope({
      repoDir,
      featureDir,
      sinceCommit: baseCommit,
      writeBaseline: true,
    });

    assert.equal(result.status, 'fail');
    assert(result.findings.some((finding) => finding.path === '.github/workflows/ci.yml'));
  } finally {
    cleanup();
  }
});

test('validateReviewScope rejects ci.yml journey matrix entry removals', () => {
  const { repoDir, featureDir, baseCommit, cleanup } = makeRepoWithBaseFiles({
    '.github/workflows/ci.yml': '',
  });
  try {
    writeCiYml(repoDir, ['happy-path', 'old-journey']);
    git(repoDir, 'add .github/workflows/ci.yml');
    git(repoDir, 'commit -m "base ci.yml"');
    commitFile(repoDir, 'src/app.ts', 'export const value = 1;\n', 'coding');
    writeCiYml(repoDir, ['happy-path']);
    git(repoDir, 'add .github/workflows/ci.yml');
    git(repoDir, 'commit -m "drop journey from matrix"');

    const result = validateReviewScope({
      repoDir,
      featureDir,
      sinceCommit: baseCommit,
      writeBaseline: true,
    });

    assert.equal(result.status, 'fail');
    assert(result.findings.some((finding) => finding.path === '.github/workflows/ci.yml'));
  } finally {
    cleanup();
  }
});

function writeShardCiYml(repoDir: string, shardCount: number): void {
  // allow-template-curly: GitHub Actions matrix expression in test fixture.
  const matrixExpr = '${{ matrix.shard }}';
  const shards = Array.from({ length: shardCount }, (_, i) => ` ${i + 1}`).join(',');
  const path = join(repoDir, '.github', 'workflows', 'ci.yml');
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(
    path,
    `name: CI\n\n` +
    `on:\n  push:\n\n` +
    `jobs:\n` +
    `  journeys:\n` +
    `    name: Golden Journey (shard ${matrixExpr}/${shardCount})\n` +
    `    strategy:\n` +
    `      matrix:\n` +
    `        shard: [${shards}]\n` +
    `    steps:\n` +
    `      - run: bash tests/journeys/run-journeys.sh --shard ${matrixExpr}/${shardCount}\n` +
    `  journeys-required:\n` +
    `    name: Golden Journeys\n` +
    `    needs: [journeys]\n` +
    `    steps:\n` +
    `      - run: echo done\n`,
    'utf-8',
  );
}

test('validateReviewScope allows ci.yml migration from journey matrix to shard matrix', () => {
  const { repoDir, featureDir, baseCommit, cleanup } = makeRepoWithBaseFiles((repoDir) => {
    writeCiYml(repoDir, ['happy-path']);
  });
  try {
    commitFile(repoDir, 'src/app.ts', 'export const value = 1;\n', 'coding');
    writeShardCiYml(repoDir, 20);
    git(repoDir, 'add .github/workflows/ci.yml');
    git(repoDir, 'commit -m "migrate journeys to shards"');

    const result = validateReviewScope({
      repoDir,
      featureDir,
      sinceCommit: baseCommit,
      writeBaseline: true,
    });

    assert.equal(result.status, 'pass');
    assert(!result.outOfScopePaths.includes('.github/workflows/ci.yml'));
  } finally {
    cleanup();
  }
});

test('validateReviewScope allows ci.yml shard count change post-migration', () => {
  const { repoDir, featureDir, baseCommit, cleanup } = makeRepoWithBaseFiles((repoDir) => {
    writeShardCiYml(repoDir, 20);
  });
  try {
    commitFile(repoDir, 'src/app.ts', 'export const value = 1;\n', 'coding');
    writeShardCiYml(repoDir, 25);
    git(repoDir, 'add .github/workflows/ci.yml');
    git(repoDir, 'commit -m "recalibrate journey shards to 25"');

    const result = validateReviewScope({
      repoDir,
      featureDir,
      sinceCommit: baseCommit,
      writeBaseline: true,
    });

    assert.equal(result.status, 'pass');
    assert(!result.outOfScopePaths.includes('.github/workflows/ci.yml'));
  } finally {
    cleanup();
  }
});

test('validateReviewScope allows ci.yml migration when comment before journeys job also changes', () => {
  // Regression test for the case where a comment preamble visually before
  // `  journeys:` ends up at the tail of the previous job's block in
  // extractCiYmlJobBlocks.  Updating that comment during migration must not
  // trigger a scope-guard rejection.
  const { repoDir, featureDir, baseCommit, cleanup } = makeRepoWithBaseFiles((repoDir) => {
    // allow-template-curly: GitHub Actions matrix expression in test fixture.
    const matrixExpr = '${{ matrix.journey }}';
    mkdirSync(join(repoDir, '.github', 'workflows'), { recursive: true });
    writeFileSync(
      join(repoDir, '.github', 'workflows', 'ci.yml'),
      `name: CI\n\n` +
      `on:\n  push:\n\n` +
      `jobs:\n` +
      `  build:\n` +
      `    steps:\n` +
      `      - run: echo build\n` +
      `\n` +
      `  # Old comment describing the journey job\n` +
      `  journeys:\n` +
      `    name: Golden Journey (${matrixExpr})\n` +
      `    strategy:\n` +
      `      matrix:\n` +
      `        journey: [ happy-path]\n` +
      `    steps:\n` +
      `      - run: echo ${matrixExpr}\n` +
      `  journeys-required:\n` +
      `    name: Golden Journeys\n` +
      `    needs: [journeys]\n` +
      `    steps:\n` +
      `      - run: echo done\n`,
      'utf-8',
    );
  });
  try {
    commitFile(repoDir, 'src/app.ts', 'export const value = 1;\n', 'coding');
    // Migrate journeys to shards AND update the comment before the journeys block.
    // allow-template-curly: GitHub Actions matrix expression in test fixture.
    const matrixExpr = '${{ matrix.shard }}';
    writeFileSync(
      join(repoDir, '.github', 'workflows', 'ci.yml'),
      `name: CI\n\n` +
      `on:\n  push:\n\n` +
      `jobs:\n` +
      `  build:\n` +
      `    steps:\n` +
      `      - run: echo build\n` +
      `\n` +
      `  # Updated comment describing sharded journeys (HOK-3689)\n` +
      `  journeys:\n` +
      `    name: Golden Journey (shard ${matrixExpr}/20)\n` +
      `    strategy:\n` +
      `      matrix:\n` +
      `        shard: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20]\n` +
      `    steps:\n` +
      `      - run: bash tests/journeys/run-journeys.sh --shard ${matrixExpr}/20\n` +
      `  journeys-required:\n` +
      `    name: Golden Journeys\n` +
      `    needs: [journeys]\n` +
      `    steps:\n` +
      `      - run: echo done\n`,
      'utf-8',
    );
    git(repoDir, 'add .github/workflows/ci.yml');
    git(repoDir, 'commit -m "migrate journeys to shards and update comment"');

    const result = validateReviewScope({
      repoDir,
      featureDir,
      sinceCommit: baseCommit,
      writeBaseline: true,
    });

    assert.equal(result.status, 'pass');
    assert(!result.outOfScopePaths.includes('.github/workflows/ci.yml'));
  } finally {
    cleanup();
  }
});

test('validateReviewScope rejects ci.yml migration that also changes unrelated jobs', () => {
  const { repoDir, featureDir, baseCommit, cleanup } = makeRepoWithBaseFiles((repoDir) => {
    writeCiYml(repoDir, ['happy-path']);
  });
  try {
    commitFile(repoDir, 'src/app.ts', 'export const value = 1;\n', 'coding');
    // Switch journeys to shards BUT also add a step to an unrelated job.
    // allow-template-curly: GitHub Actions matrix expression in test fixture.
    const matrixExpr = '${{ matrix.shard }}';
    writeFileSync(
      join(repoDir, '.github', 'workflows', 'ci.yml'),
      `name: CI\n\n` +
      `on:\n  push:\n\n` +
      `jobs:\n` +
      `  build:\n` +
      `    steps:\n` +
      `      - run: echo extra-step-added\n` +
      `  journeys:\n` +
      `    name: Golden Journey (shard ${matrixExpr}/20)\n` +
      `    strategy:\n` +
      `      matrix:\n` +
      `        shard: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20]\n` +
      `    steps:\n` +
      `      - run: bash tests/journeys/run-journeys.sh --shard ${matrixExpr}/20\n`,
      'utf-8',
    );
    git(repoDir, 'add .github/workflows/ci.yml');
    git(repoDir, 'commit -m "migrate + add extra step"');

    const result = validateReviewScope({
      repoDir,
      featureDir,
      sinceCommit: baseCommit,
      writeBaseline: true,
    });

    assert.equal(result.status, 'fail');
    assert(result.findings.some((finding) => finding.path === '.github/workflows/ci.yml'));
  } finally {
    cleanup();
  }
});

test('validateReviewScope still applies deletion budget to required files', () => {
  const { repoDir, featureDir, baseCommit, cleanup } = makeRepoWithBaseFiles({
    'tests/run-unit-tests.sh': '#!/bin/bash\n' + 'line\n'.repeat(60),
  });
  try {
    commitFile(repoDir, 'src/app.ts', 'export const value = 1;\n', 'coding');
    // tests/run-unit-tests.sh is required but not in the task baseline.
    // Deleting 51 lines trips the +<1/-50 budget.
    writeFileSync(join(repoDir, 'tests/run-unit-tests.sh'), '# empty\n');
    git(repoDir, 'add tests/run-unit-tests.sh');
    git(repoDir, 'commit -m "delete required file"');

    const result = validateReviewScope({
      repoDir,
      featureDir,
      sinceCommit: baseCommit,
      writeBaseline: true,
    });

    assert.equal(result.status, 'fail');
    assert(!result.outOfScopePaths.includes('tests/run-unit-tests.sh'));
    assert(result.findings.some((finding) =>
      finding.category === 'deletion-budget' && finding.path === 'tests/run-unit-tests.sh'));
  } finally {
    cleanup();
  }
});

// ────────────────────────────────────────────────────────────────
// CLI exit contract: 0 pass / 1 policy violation / 2 tool failure
// ────────────────────────────────────────────────────────────────

const CLI_TOOL = join(process.cwd(), 'tools', 'check-review-scope.ts');

function runCli(repoDir: string): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, [CLI_TOOL, '--repo-dir', repoDir], { encoding: 'utf-8' });
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

test('check-review-scope CLI exits 0 when staged changes are in git-derived scope', () => {
  const { repoDir, cleanup } = makeGitOnlyRepo();
  try {
    git(repoDir, 'checkout -b task/cli-pass');
    commitFile(repoDir, 'tools/observer.ts', 'export const a = 1;\n', 'task work');
    stageFile(repoDir, 'tools/observer.ts', 'export const a = 2;\n');

    const { status, stdout } = runCli(repoDir);

    assert.equal(status, 0, `expected exit 0, got ${status}: ${stdout}`);
    assert.match(stdout, /Review scope guard passed/);
  } finally {
    cleanup();
  }
});

test('check-review-scope CLI exits 1 and lists paths on a policy violation', () => {
  const { repoDir, cleanup } = makeGitOnlyRepo();
  try {
    git(repoDir, 'checkout -b task/cli-fail');
    commitFile(repoDir, 'tools/observer.ts', 'export const a = 1;\n', 'task work');
    stageFile(repoDir, 'tools/unrelated.ts', 'export const b = 2;\n');

    const { status, stdout } = runCli(repoDir);

    assert.equal(status, 1, `expected exit 1, got ${status}: ${stdout}`);
    assert.match(stdout, /tools\/unrelated\.ts/);
    assert.match(stdout, /No review commit may be created/);
  } finally {
    cleanup();
  }
});

test('check-review-scope CLI exits 2 and reports unverified on a git failure', () => {
  // A config file explicitly implies the integration branch, but the branch
  // does not exist locally: merge-base fails, which must be a tool error —
  // never a pass and never a policy violation.
  const repoDir = mkdtempSync(join(tmpdir(), 'review-scope-guard-broken-'));
  try {
    git(repoDir, 'init -b main');
    git(repoDir, 'config user.name "Test User"');
    git(repoDir, 'config user.email "test@example.com"');
    writeFileSync(join(repoDir, '.wavemill-config.json'), JSON.stringify({
      reviewMerge: { crossPrRevertCheck: { enabled: false } },
    }));
    commitFile(repoDir, 'README.md', 'base\n', 'base');

    const { status, stdout } = runCli(repoDir);

    assert.equal(status, 2, `expected exit 2, got ${status}: ${stdout}`);
    assert.match(stdout, /could not verify/);
    assert.match(stdout, /unverified/);
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test('invariant companion rules admit a required companion while its trigger is in the diff (HOK-3545)', () => {
  const { repoDir, featureDir, baseCommit, cleanup } = makeRepo();
  try {
    commitFile(repoDir, 'src/app.ts', 'export const value = 1;\n', 'coding');
    validateReviewScope({ repoDir, featureDir, sinceCommit: baseCommit, writeBaseline: true });

    // The reviewer adds a marker write in scope and registers it with the reconciler.
    stageFile(repoDir, 'src/app.ts', 'export const value = 1;\n// marker_write "$dir/.held.json" --expires-on head\n');
    stageFile(repoDir, 'shared/lib/condition-reconciler.sh', 'held_marker=1\n');
    // A new schema needs its regenerated validator; a new flag needs its baseline row.
    stageFile(repoDir, 'shared/schemas/thing.schema.json', '{}\n');
    stageFile(repoDir, 'shared/validators/thing.validator.cjs', 'module.exports = {};\n');
    stageFile(repoDir, 'src/app.test.ts', "process.env.WAVEMILL_THING = '1';\n");
    stageFile(repoDir, 'tools/feature-flags-baseline.txt', 'WAVEMILL_THING\n');

    const result = validateReviewScope({ repoDir, featureDir, includeWorkingTree: true, writeBaseline: false });

    assert.deepEqual(
      result.ruleAdmittedPaths,
      [
        { path: 'shared/lib/condition-reconciler.sh', ruleId: 'condition-markers' },
        { path: 'shared/validators/thing.validator.cjs', ruleId: 'schema-validators' },
        { path: 'tools/feature-flags-baseline.txt', ruleId: 'feature-flags' },
      ],
    );
    // The schema itself is not a companion: it stays out of scope.
    assert.deepEqual(result.outOfScopePaths, ['shared/schemas/thing.schema.json']);
  } finally {
    cleanup();
  }
});

test('validateReviewScope admits a ratchet count lowered after the review baseline was captured', () => {
  const { repoDir, featureDir, cleanup } = makeRepo();
  try {
    const allowlist = 'tools/retry-sentinel-allowlist.txt';
    git(repoDir, 'checkout auto/integration');
    const launchBase = commitFile(
      repoDir,
      allowlist,
      'src/app.ts 6 # bounded retry increments\n',
      'base ratchet count',
    );
    git(repoDir, 'checkout task/scope-guard');
    git(repoDir, 'merge --ff-only auto/integration');

    commitFile(repoDir, 'src/app.ts', 'export const value = 1;\n', 'coding');
    validateReviewScope({ repoDir, featureDir, sinceCommit: launchBase, writeBaseline: true });

    commitFile(repoDir, allowlist, 'src/app.ts 5 # bounded retry increments\n', 'lower ratchet count');
    const result = validateReviewScope({ repoDir, featureDir, writeBaseline: false });

    assert.equal(result.ok, true, result.message);
    assert.deepEqual(result.ruleAdmittedPaths, [{ path: allowlist, ruleId: 'ratchet-allowlist' }]);
    assert.equal(result.baselinePaths.includes(allowlist), false);
  } finally {
    cleanup();
  }
});

test('validateReviewScope admits a ratchet row deleted after the review baseline was captured', () => {
  const { repoDir, featureDir, cleanup } = makeRepo();
  try {
    const allowlist = 'tools/settled-attempt-allowlist.txt';
    git(repoDir, 'checkout auto/integration');
    const launchBase = commitFile(
      repoDir,
      allowlist,
      'src/app.ts 1 # final task-path-probe finding\n',
      'base settled-attempt entry',
    );
    git(repoDir, 'checkout task/scope-guard');
    git(repoDir, 'merge --ff-only auto/integration');

    commitFile(repoDir, 'src/app.ts', 'export const value = 1;\n', 'coding removes last finding');
    validateReviewScope({ repoDir, featureDir, sinceCommit: launchBase, writeBaseline: true });

    commitFile(repoDir, allowlist, '', 'delete exhausted allowlist row');
    const result = validateReviewScope({ repoDir, featureDir, writeBaseline: false });

    assert.equal(result.ok, true, result.message);
    assert.deepEqual(result.ruleAdmittedPaths, [{ path: allowlist, ruleId: 'ratchet-allowlist' }]);
    assert.equal(result.baselinePaths.includes(allowlist), false);
  } finally {
    cleanup();
  }
});

test('validateReviewScope classifies a staged ratchet edit from the index, not the committed head', () => {
  const { repoDir, featureDir, cleanup } = makeRepo();
  try {
    const allowlist = 'tools/retry-sentinel-allowlist.txt';
    git(repoDir, 'checkout auto/integration');
    const launchBase = commitFile(repoDir, allowlist, 'src/app.ts 6 # bounded retry increments\n', 'base ratchet count');
    git(repoDir, 'checkout task/scope-guard');
    git(repoDir, 'merge --ff-only auto/integration');
    commitFile(repoDir, 'src/app.ts', 'export const value = 1;\n', 'coding');
    validateReviewScope({ repoDir, featureDir, sinceCommit: launchBase, writeBaseline: true });

    writeFileSync(join(repoDir, allowlist), 'src/app.ts 5 # bounded retry increments\n');
    git(repoDir, `add ${allowlist}`);
    const result = validateReviewScope({ repoDir, featureDir, writeBaseline: false, includeWorkingTree: false });

    assert.equal(result.ok, true, result.message);
    assert.deepEqual(result.ruleAdmittedPaths, [{ path: allowlist, ruleId: 'ratchet-allowlist' }]);
  } finally {
    cleanup();
  }
});

test('validateReviewScope admits a staged ratchet row deletion when the path is absent from the index', () => {
  const { repoDir, featureDir, cleanup } = makeRepo();
  try {
    const allowlist = 'tools/settled-attempt-allowlist.txt';
    git(repoDir, 'checkout auto/integration');
    const launchBase = commitFile(repoDir, allowlist, 'src/app.ts 1 # final finding\n', 'base settled-attempt entry');
    git(repoDir, 'checkout task/scope-guard');
    git(repoDir, 'merge --ff-only auto/integration');
    commitFile(repoDir, 'src/app.ts', 'export const value = 1;\n', 'coding removes last finding');
    validateReviewScope({ repoDir, featureDir, sinceCommit: launchBase, writeBaseline: true });

    writeFileSync(join(repoDir, allowlist), '');
    git(repoDir, `add ${allowlist}`);
    const result = validateReviewScope({ repoDir, featureDir, includeWorkingTree: false, writeBaseline: false });

    assert.equal(result.ok, true, result.message);
    assert.deepEqual(result.ruleAdmittedPaths, [{ path: allowlist, ruleId: 'ratchet-allowlist' }]);
  } finally {
    cleanup();
  }
});

test('validateReviewScope admits an unstaged ratchet row deletion in the working tree (includeWorkingTree)', () => {
  const { repoDir, featureDir, cleanup } = makeRepo();
  try {
    const allowlist = 'tools/settled-attempt-allowlist.txt';
    git(repoDir, 'checkout auto/integration');
    const launchBase = commitFile(repoDir, allowlist, 'src/app.ts 1 # final finding\n', 'base settled-attempt entry');
    git(repoDir, 'checkout task/scope-guard');
    git(repoDir, 'merge --ff-only auto/integration');
    commitFile(repoDir, 'src/app.ts', 'export const value = 1;\n', 'coding removes last finding');
    validateReviewScope({ repoDir, featureDir, sinceCommit: launchBase, writeBaseline: true });

    // `rm`, not `git rm` or `git add`: the index still holds the pre-deletion
    // blob, so the working tree is the only place the deletion is visible.
    unlinkSync(join(repoDir, allowlist));
    const result = validateReviewScope({ repoDir, featureDir, includeWorkingTree: true, writeBaseline: false });

    assert.equal(result.ok, true, result.message);
    assert.deepEqual(result.ruleAdmittedPaths, [{ path: allowlist, ruleId: 'ratchet-allowlist' }]);
  } finally {
    cleanup();
  }
});

test('a companion without its trigger, or a non-companion file, is still refused (HOK-3545)', () => {
  const { repoDir, featureDir, baseCommit, cleanup } = makeRepo();
  try {
    commitFile(repoDir, 'src/app.ts', 'export const value = 1;\n', 'coding');
    validateReviewScope({ repoDir, featureDir, sinceCommit: baseCommit, writeBaseline: true });

    stageFile(repoDir, 'shared/lib/condition-reconciler.sh', '# marker_write --expires-on head\n');
    stageFile(repoDir, 'docs/workflow-definitions.md', 'one word\n');

    const result = validateReviewScope({ repoDir, featureDir, includeWorkingTree: true, writeBaseline: false });

    assert.equal(result.status, 'fail');
    assert.deepEqual(result.ruleAdmittedPaths, []);
    assert.deepEqual(result.outOfScopePaths, ['docs/workflow-definitions.md', 'shared/lib/condition-reconciler.sh']);
  } finally {
    cleanup();
  }
});

test('an untracked companion is admitted by a trigger in an untracked file (HOK-3545)', () => {
  const { repoDir, featureDir, baseCommit, cleanup } = makeRepo();
  try {
    commitFile(repoDir, 'src/app.ts', 'export const value = 1;\n', 'coding');
    validateReviewScope({ repoDir, featureDir, sinceCommit: baseCommit, writeBaseline: true });

    mkdirSync(join(repoDir, 'src'), { recursive: true });
    writeFileSync(join(repoDir, 'src/app.test.ts'), 'launch_tracked_job my-kind\n');
    mkdirSync(join(repoDir, 'shared/lib'), { recursive: true });
    writeFileSync(join(repoDir, 'shared/lib/job-tracker.ts'), "export const CHECK_JOB_KINDS = ['my-kind'];\n");

    const result = validateReviewScope({ repoDir, featureDir, includeWorkingTree: true, writeBaseline: false });

    assert.deepEqual(result.ruleAdmittedPaths, [{ path: 'shared/lib/job-tracker.ts', ruleId: 'tracked-job-kinds' }]);
    assert.equal(result.outOfScopePaths.includes('shared/lib/job-tracker.ts'), false);
  } finally {
    cleanup();
  }
});

test('check-review-scope CLI prints restore commands and a findings snippet that clear the refusal (HOK-3545)', () => {
  const { repoDir, cleanup } = makeGitOnlyRepo();
  try {
    git(repoDir, 'checkout -b task/cli-remedy');
    commitFile(repoDir, 'tools/observer.ts', 'export const a = 1;\n', 'task work');
    stageFile(repoDir, 'tools/unrelated.ts', 'export const b = 2;\n');
    stageFile(repoDir, 'README.md', 'reviewer edit\n');
    writeFileSync(join(repoDir, 'tools/scratch.ts'), 'scratch\n');

    const refused = runCli(repoDir);
    assert.equal(refused.status, 1, refused.stdout);
    const restore = refused.stdout.split('\n').filter((line) => /^ {2}(git rm|git restore|rm) /.test(line));
    assert.deepEqual(restore.map((line) => line.trim()).sort(), [
      "git restore --source=HEAD --staged --worktree -- 'README.md'",
      "git rm -f --quiet -- 'tools/unrelated.ts'",
      "rm -f -- 'tools/scratch.ts'",
    ]);
    const snippet = refused.stdout.split('\n').find((line) => line.trim().startsWith('[{"category":"scope-violation"'));
    assert.ok(snippet, refused.stdout);
    assert.deepEqual(
      (JSON.parse(snippet.trim()) as Array<{ offendingPath: string }>).map((finding) => finding.offendingPath).sort(),
      ['README.md', 'tools/scratch.ts', 'tools/unrelated.ts'],
    );

    for (const command of restore) execSync(command.trim(), { cwd: repoDir });
    const cleared = runCli(repoDir);
    assert.notEqual(cleared.status, 1, cleared.stdout);
  } finally {
    cleanup();
  }
});

test('admits wavemill declared without ./workaround (HOK-3692 replay)', () => {
  // HOK-3692: plan declared `wavemill` in ## Files to Modify;
  // the scope guard refused it because the old parser required a slash or extension.
  // The workaround was `./wavemill`. This test asserts the workaround is unnecessary.
  const repoDir = mkdtempSync(join(tmpdir(), 'review-scope-guard-hok3692-'));
  try {
    git(repoDir, 'init -b auto/integration');
    git(repoDir, 'config user.name "Test User"');
    git(repoDir, 'config user.email "test@example.com"');
    writeFileSync(join(repoDir, '.wavemill-config.json'), JSON.stringify({
      reviewMerge: { crossPrRevertCheck: { enabled: false } },
    }));
    // Commit `wavemill` as a tracked file on the base branch.
    writeFileSync(join(repoDir, 'wavemill'), '#!/usr/bin/env node\n');
    git(repoDir, 'add .');
    const baseCommit = git(repoDir, 'commit -m "base"');
    const revBase = git(repoDir, 'rev-parse HEAD');

    git(repoDir, 'checkout -b task/hok3692-test');
    const featureDir = join(repoDir, 'features', 'hok3692');
    mkdirSync(featureDir, { recursive: true });
    writeFileSync(join(featureDir, 'selected-task.json'), JSON.stringify({
      taskId: 'HOK-3692',
      featureName: 'hok3692',
      reviewBaseCommit: revBase,
    }));
    writeFileSync(join(featureDir, 'task-packet.md'), [
      '# Plan: HOK-3692 replay',
      '',
      '## Files to Modify',
      '',
      '- `wavemill`',
      '',
    ].join('\n'));

    // Modify `wavemill` on this task branch.
    writeFileSync(join(repoDir, 'wavemill'), '#!/usr/bin/env node\n// updated\n');
    git(repoDir, 'add wavemill');
    git(repoDir, 'commit -m "update wavemill"');

    const result = validateReviewScope({
      repoDir,
      featureDir,
      sinceCommit: revBase,
      writeBaseline: true,
    });

    // `wavemill` is in the declared scope; the guard must admit it.
    const refusals = result.findings.filter((f) => f.path === 'wavemill');
    assert.equal(refusals.length, 0, `wavemill should be admitted; findings: ${JSON.stringify(result.findings)}`);
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});
