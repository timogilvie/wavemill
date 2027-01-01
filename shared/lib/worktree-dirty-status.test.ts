import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  filterWorktreeDirtyStatus,
  isWavemillOwnedDirtyPath,
  readTaskDirtyPaths,
  readWorktreeDirtyStatus,
} from './worktree-dirty-status.ts';
const OBSERVER = '.wavemill/observer-findings.jsonl';
const REGISTRY = 'prompt-registry.jsonl';

// HOK-3088 unit coverage for the shared at-risk predicate. The filter must
// match the shell helper `wavemill_worktree_dirty_status` in wavemill-common.sh
// exactly - anything that leaks past the filter here will silently disagree
// with cleanup's dirty_worktree refusal and with the shell safety guards.

test('filter drops untracked controller-owned artifacts and nothing else', () => {
  const raw = [
    `?? ${OBSERVER}`,
    `?? ${REGISTRY}`,
    ` M ${REGISTRY}`,
    ' M src/app.ts',
    '?? tools/new-tool.ts',
    '?? tests/new-fixture.ts',
  ].join('\n');
  const filtered = filterWorktreeDirtyStatus(raw);
  assert.deepEqual(filtered, [
    ` M ${REGISTRY}`,
    ' M src/app.ts',
    '?? tools/new-tool.ts',
    '?? tests/new-fixture.ts',
  ]);
});

test('filter keeps all tracked prompt-registry edits', () => {
  const raw = [
    `M  ${REGISTRY}`,
    ` M ${REGISTRY}`,
    `?? some/other/${REGISTRY}`,
  ].join('\n');
  const filtered = filterWorktreeDirtyStatus(raw);
  assert.deepEqual(filtered, [
    `M  ${REGISTRY}`,
    ` M ${REGISTRY}`,
    `?? some/other/${REGISTRY}`,
  ]);
});

test('filter treats empty and trailing-blank porcelain output as clean', () => {
  assert.deepEqual(filterWorktreeDirtyStatus(''), []);
  assert.deepEqual(filterWorktreeDirtyStatus('\n\n'), []);
});

test('filter drops declared eval runtime output but keeps unknown .wavemill changes', () => {
  const raw = [
    `?? ${OBSERVER}`,
    '?? .wavemill/evals/artifacts/HOK-3056/notes.md',
    ' M .wavemill/registry/session.jsonl',
  ].join('\n');
  const filtered = filterWorktreeDirtyStatus(raw);
  assert.deepEqual(filtered, [' M .wavemill/registry/session.jsonl']);
});

function makeGitRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'worktree-dirty-status-'));
  execFileSync('git', ['init', '-q', '-b', 'main', dir], { stdio: 'ignore' });
  execFileSync('git', ['-C', dir, 'config', 'user.email', 'test@example.com'], { stdio: 'ignore' });
  execFileSync('git', ['-C', dir, 'config', 'user.name', 'Test'], { stdio: 'ignore' });
  writeFileSync(join(dir, 'README.md'), 'seed\n');
  execFileSync('git', ['-C', dir, 'add', 'README.md'], { stdio: 'ignore' });
  execFileSync('git', ['-C', dir, 'commit', '-q', '-m', 'seed'], { stdio: 'ignore' });
  return dir;
}

test('readWorktreeDirtyStatus reports absent when the worktree directory does not exist', () => {
  const result = readWorktreeDirtyStatus({ worktree: '/tmp/definitely-not-a-worktree-12345' });
  assert.equal(result.state, 'absent');
  assert.deepEqual(result.lines, []);
});

test('readWorktreeDirtyStatus reports unreadable when git fails', () => {
  const dir = mkdtempSync(join(tmpdir(), 'worktree-dirty-status-notgit-'));
  try {
    const result = readWorktreeDirtyStatus({ worktree: dir });
    assert.equal(result.state, 'unreadable');
    assert.deepEqual(result.lines, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('readWorktreeDirtyStatus reports clean on an empty tree', () => {
  const dir = makeGitRepo();
  try {
    const result = readWorktreeDirtyStatus({ worktree: dir });
    assert.equal(result.state, 'clean');
    assert.deepEqual(result.lines, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('readWorktreeDirtyStatus surfaces the HOK-3056 shape: modified tracked file + untracked new files', () => {
  const dir = makeGitRepo();
  try {
    writeFileSync(join(dir, 'README.md'), 'seed\nedited\n');
    mkdirSync(join(dir, 'shared', 'lib'), { recursive: true });
    mkdirSync(join(dir, 'tools'), { recursive: true });
    writeFileSync(join(dir, 'shared', 'lib', 'mcp-client.ts'), 'export {};\n');
    writeFileSync(join(dir, 'tools', 'mcp.ts'), 'export {};\n');
    const result = readWorktreeDirtyStatus({ worktree: dir });
    assert.equal(result.state, 'dirty');
    // Exact set of paths (order-independent) so path-cap trimming stays deterministic.
    const paths = result.lines.map((line) => line.slice(3)).sort();
    assert.deepEqual(paths, [
      'README.md',
      'shared/lib/mcp-client.ts',
      'tools/mcp.ts',
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('readWorktreeDirtyStatus reports clean when only the excluded controller artifacts are present', () => {
  const dir = makeGitRepo();
  try {
    mkdirSync(join(dir, '.wavemill'), { recursive: true });
    mkdirSync(join(dir, '.wavemill'), { recursive: true });
    writeFileSync(join(dir, OBSERVER), '{"finding":"ignored"}\n');
    writeFileSync(join(dir, REGISTRY), '{"prompt":"ignored"}\n');
    const result = readWorktreeDirtyStatus({ worktree: dir });
    assert.equal(result.state, 'clean');
    assert.deepEqual(result.lines, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('readWorktreeDirtyStatus reports dirty when the observer artifact sits next to a real change', () => {
  const dir = makeGitRepo();
  try {
    mkdirSync(join(dir, '.wavemill'), { recursive: true });
    mkdirSync(join(dir, '.wavemill'), { recursive: true });
    writeFileSync(join(dir, OBSERVER), '{"finding":"ignored"}\n');
    writeFileSync(join(dir, 'src.ts'), 'real change\n');
    const result = readWorktreeDirtyStatus({ worktree: dir });
    assert.equal(result.state, 'dirty');
    assert.deepEqual(result.lines, ['?? src.ts']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('readWorktreeDirtyStatus treats gitignored non-mill files (node_modules, ignored feature dirs) as clean', () => {
  const dir = makeGitRepo();
  try {
    writeFileSync(join(dir, '.gitignore'), 'node_modules/\nfeatures/\n');
    execFileSync('git', ['-C', dir, 'add', '.gitignore'], { stdio: 'ignore' });
    execFileSync('git', ['-C', dir, 'commit', '-q', '-m', 'ignore'], { stdio: 'ignore' });
    mkdirSync(join(dir, 'node_modules', 'pkg'), { recursive: true });
    writeFileSync(join(dir, 'node_modules', 'pkg', 'index.js'), 'module.exports = 1;\n');
    mkdirSync(join(dir, 'features', 'slug'), { recursive: true });
    writeFileSync(join(dir, 'features', 'slug', 'plan.md'), '# plan\n');
    const result = readWorktreeDirtyStatus({ worktree: dir });
    assert.equal(result.state, 'clean');
    assert.deepEqual(result.lines, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// HOK-3160 Class B: generated-artifact allowlist expansion. The dashboard
// kept delivered tasks indefinitely when the only "dirt" was a tool-written
// audit, review-result, or trace-metadata file. These must not retain.

test('filter drops .wavemill/audits/* untracked files (HOK-3160 Class B)', () => {
  const raw = [
    '?? .wavemill/audits/openrouter-alias-drift.json',
    '?? .wavemill/audits/launch-priority-coverage.json',
    '?? .wavemill/audits/certifications/some-report.json',
    '?? src/real-change.ts',
  ].join('\n');
  assert.deepEqual(filterWorktreeDirtyStatus(raw), ['?? src/real-change.ts']);
});

test('filter drops only untracked features/<slug> mill artifacts', () => {
  const raw = [
    '?? features/some-slug/.review-result.json',
    ' M features/some-slug/.review-result.json',
    '?? features/some-slug/.needs-attention',
    '?? features/some-slug/.terminal-history.jsonl',
    ' M features/some-slug/.terminal-history.jsonl',
    '?? features/some-slug/.ready-bypass-warned',
    '?? features/some-slug/.coding-complete',
    '?? features/some-slug/.workflow-aborted',
    '?? features/some-slug/.coding-blocked-completion.json',
    '?? features/some-slug/user-notes.md',
  ].join('\n');
  assert.deepEqual(filterWorktreeDirtyStatus(raw), [
    ' M features/some-slug/.review-result.json',
    ' M features/some-slug/.terminal-history.jsonl',
    '?? features/some-slug/user-notes.md',
  ]);
});

test('filter does NOT drop arbitrary files under .wavemill/ outside declared output', () => {
  const raw = [
    '?? .wavemill/notes.md',
    '?? .wavemill/registry/resources.jsonl',
    '?? .wavemill/registry/session.jsonl',
    '?? .wavemill/registry-notes/session.jsonl',
  ].join('\n');
  // All of .wavemill/registry/ is mill-owned (HOK-3808); its siblings are not.
  assert.deepEqual(filterWorktreeDirtyStatus(raw), [
    '?? .wavemill/notes.md',
    '?? .wavemill/registry-notes/session.jsonl',
  ]);
});

test('filter does NOT drop audits paths with a tracked porcelain code', () => {
  // A tracked and modified audit file is a declared change in the branch;
  // keep it as dirt. Only untracked audits are tool output.
  const raw = [
    ' M .wavemill/audits/openrouter-alias-drift.json',
    'MM .wavemill/audits/openrouter-alias-drift.json',
    '?? .wavemill/audits/openrouter-alias-drift.json',
  ].join('\n');
  assert.deepEqual(filterWorktreeDirtyStatus(raw), [
    ' M .wavemill/audits/openrouter-alias-drift.json',
    'MM .wavemill/audits/openrouter-alias-drift.json',
  ]);
});

// protects: HOK-3514 — the completion gate's dirty list matches the monitor's handoff check.
test.describe('readTaskDirtyPaths', () => {
  test('lists task dirt (including renames, nested untracked files) and drops Wavemill-owned output', () => {
    const repo = mkdtempSync(join(tmpdir(), 'task-dirty-'));
    try {
      const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
      git('init', '-q'); git('config', 'user.email', 't@example.invalid'); git('config', 'user.name', 'T');
      writeFileSync(join(repo, 'old name.ts'), 'x\n');
      git('add', '.'); git('commit', '-qm', 'base');
      git('mv', 'old name.ts', 'new name.ts');
      mkdirSync(join(repo, 'shared/lib'), { recursive: true });
      writeFileSync(join(repo, 'shared/lib/scratch.txt'), 's\n');
      mkdirSync(join(repo, 'features/demo'), { recursive: true });
      writeFileSync(join(repo, 'features/demo/.coding-complete'), '{}\n');
      writeFileSync(join(repo, 'features/demo/plan.md'), '#\n');
      writeFileSync(join(repo, 'features/demo/notes.md'), 'task output\n');
      mkdirSync(join(repo, '.wavemill'), { recursive: true });
      writeFileSync(join(repo, '.wavemill/native-status.json'), '{}\n');
      writeFileSync(join(repo, '.wavemill/unlisted-output.json'), '{}\n');
      const result = readTaskDirtyPaths({ worktree: repo, slug: 'demo' });
      assert.deepEqual(result, {
        state: 'readable',
        // A rename reports its destination, as the monitor's coding_output_dirty_paths does.
        paths: ['.wavemill/unlisted-output.json', 'features/demo/notes.md', 'new name.ts', 'shared/lib/scratch.txt'],
      });
    } finally { rmSync(repo, { recursive: true, force: true }); }
  });

  test('reports unreadable outside a git repository', () => {
    const dir = mkdtempSync(join(tmpdir(), 'task-dirty-nogit-'));
    try {
      assert.equal(readTaskDirtyPaths({ worktree: dir, slug: 'demo' }).state, 'unreadable');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test('isWavemillOwnedDirtyPath scopes feature artifacts to the task slug', () => {
    assert.equal(isWavemillOwnedDirtyPath('features/demo/.native-intended-files.json', 'demo'), true);
    assert.equal(isWavemillOwnedDirtyPath('features/other/.coding-complete', 'demo'), false);
    assert.equal(isWavemillOwnedDirtyPath('features/demo/task-packet-details.md', 'demo'), true);
    assert.equal(isWavemillOwnedDirtyPath('.claude/settings.local.json', 'demo'), true);
    assert.equal(isWavemillOwnedDirtyPath('.wavemill/unlisted-output.json', 'demo'), false);
    assert.equal(isWavemillOwnedDirtyPath('scratch.txt', 'demo'), false);
  });
});
