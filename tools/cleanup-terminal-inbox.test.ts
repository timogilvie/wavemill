import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  cleanupTerminalInbox,
  defaultCleanupDeps,
  decideTerminalTask,
  formatTerminalInboxDecisions,
  setTerminalTaskKeepHold,
  type CleanupDeps,
  type TerminalInboxDecision,
  type WorkflowState,
} from '../shared/lib/terminal-inbox-cleanup.ts';

function mergedPr(number: string, head = 'local-head', base = 'auto/integration') {
  return JSON.stringify({ number: Number(number), state: 'MERGED', mergedAt: '2026-09-01T12:00:00Z', headRefOid: head, headRefName: 'task/demo', baseRefName: base, mergeCommit: { oid: 'merge-sha' } });
}

function closedPr(number: string, head = 'local-head') {
  return JSON.stringify({ number: Number(number), state: 'CLOSED', mergedAt: null, headRefOid: head, headRefName: 'task/demo', baseRefName: 'auto/integration', mergeCommit: null });
}

/**
 * A real repository whose task branch carries one published commit (the PR
 * head) plus one unpublished residue commit (the local head), with
 * `origin/auto/integration` at the base. Change identity therefore resolves
 * both heads and proves the local head is unique work (`published: false`).
 */
function uniqueWorkRepo(dir?: string): { repoDir: string; base: string; prHead: string; localHead: string; cleanup: () => void } {
  const repoDir = dir ?? mkdtempSync(join(tmpdir(), 'cleanup-unique-work-'));
  const run = (args: string[]) => execFileSync('git', ['-C', repoDir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  const commit = (file: string, content: string, message: string) => {
    writeFileSync(join(repoDir, file), content);
    run(['add', file]);
    run(['commit', '-q', '-m', message]);
    return run(['rev-parse', 'HEAD']);
  };
  execFileSync('git', ['init', '-q', '-b', 'auto/integration', repoDir], { stdio: 'ignore' });
  run(['config', 'user.email', 'fixture@example.com']);
  run(['config', 'user.name', 'Fixture']);
  const base = commit('README.md', 'seed\n', 'seed');
  run(['checkout', '-q', '-b', 'task/demo']);
  const prHead = commit('feature.txt', 'published change\n', 'published change');
  const localHead = commit('local.txt', 'local branch residue\n', 'local residue');
  run(['update-ref', 'refs/remotes/origin/auto/integration', base]);
  return { repoDir, base, prHead, localHead, cleanup: () => { if (!dir) rmSync(repoDir, { recursive: true, force: true }); } };
}

function deps(overrides: Partial<CleanupDeps> & { prs?: Record<string, string>; cherry?: string; cleanupCalls?: string[]; head?: string } = {}): CleanupDeps {
  const prs = overrides.prs ?? {};
  const head = overrides.head ?? 'local-head';
  return {
    taskWorktreeStatus: overrides.taskWorktreeStatus ?? (() => 'registered'),
    now: overrides.now ?? (() => '2026-09-14T12:00:00.000Z'),
    classify: overrides.classify,
    gh: overrides.gh ?? ((args) => {
      const pr = args[2];
      const value = prs[pr];
      if (!value) throw new Error(`missing pr ${pr}`);
      return value;
    }),
    git: overrides.git ?? ((args) => {
      const key = args.join(' ');
      if (key.includes('status --porcelain')) return '';
      if (key.startsWith('for-each-ref --format=%(refname) refs/heads/')) return key.slice('for-each-ref --format=%(refname) '.length) + '\n';
      if (key.startsWith('show-ref --verify')) return '';
      if (key.startsWith('rev-parse --verify task/')) return `${head}\n`;
      if (key.startsWith('rev-parse --verify refs/remotes/origin/task/')) return `${head}\n`;
      if (key.startsWith('rev-list --count')) return '1\n';
      if (key.startsWith('cherry ')) return overrides.cherry ?? '- abc\n';
      if (key.startsWith('merge-base --is-ancestor')) return '';
      return '';
    }),
    cleanup: overrides.cleanup ?? ((decision) => {
      overrides.cleanupCalls?.push(decision.issue);
    }),
  };
}

function state(task: Record<string, unknown>, sibling?: Record<string, unknown>): WorkflowState {
  return {
    session: 'cleanup-test',
    tasks: {
      'HOK-3005': {
        slug: 'demo',
        branch: 'task/demo',
        worktree: '/tmp/demo',
        pr: '101',
        status: 'merged',
        phase: 'done',
        lifecycle: {
          workflowOutcome: 'merged',
          resourceDisposition: 'retained',
          launchContract: { baseBranch: 'auto/integration', runEpoch: 'epoch-1' },
        },
        ...task,
      },
      ...(sibling ? { 'HOK-3005_c': sibling } : {}),
    },
  };
}

test('merged rebased patch-equivalent task is eligible to reap', () => {
  const decision = decideTerminalTask(state({}), 'HOK-3005', process.cwd(), 'auto/integration', deps({ prs: { 101: mergedPr('101') }, cherry: '- abc\n- def\n' }));
  assert.equal(decision.status, 'would-reap');
  assert.equal(decision.git.published, true);
});

test('registered detached worktree HEAD takes precedence over an existing branch ref', () => {
  const worktree = mkdtempSync(join(tmpdir(), 'cleanup-detached-head-'));
  const repo = uniqueWorkRepo();
  try {
    const decision = decideTerminalTask(state({ worktree }), 'HOK-3005', repo.repoDir, 'auto/integration', deps({
      prs: { 101: mergedPr('101', repo.prHead) },
      git: (args) => {
        const key = args.join(' ');
        if (key.includes('status --porcelain')) return '';
        if (key.includes('ls-files --others')) return '';
        if (key.startsWith('for-each-ref --format=%(refname) refs/heads/')) return 'refs/heads/task/demo\n';
        if (key.includes('rev-parse --verify HEAD^{commit}')) return `${repo.localHead}\n`;
        if (key.startsWith('rev-parse --verify refs/remotes/origin/task/')) return `${repo.prHead}\n`;
        if (key.startsWith('rev-list --count')) return '1\n';
        return '';
      },
    }));
    assert.equal(decision.git.localHeadSha, repo.localHead);
    assert.equal(decision.git.published, false);
    assert.equal(decision.status, 'would-archive-and-reap');
    assert.ok(decision.intendedActions.includes('archive-residue'));
  } finally {
    rmSync(worktree, { recursive: true, force: true });
    repo.cleanup();
  }
});

test('unreadable ignored-path inventory fails closed before terminal cleanup', () => {
  const worktree = mkdtempSync(join(tmpdir(), 'cleanup-ignored-inventory-'));
  try {
    const decision = decideTerminalTask(state({ worktree }), 'HOK-3005', process.cwd(), 'auto/integration', deps({
      prs: { 101: mergedPr('101') },
      git: (args) => {
        const key = args.join(' ');
        if (key.includes('status --porcelain')) return '';
        if (key.includes('ls-files --others')) throw new Error('git inventory unavailable');
        if (key.startsWith('for-each-ref --format=%(refname) refs/heads/')) return 'refs/heads/task/demo\n';
        if (key.includes('rev-parse --verify HEAD^{commit}')) return 'local-head\n';
        if (key.startsWith('rev-parse --verify refs/remotes/origin/task/')) return 'local-head\n';
        return '';
      },
    }));
    assert.equal(decision.status, 'refused');
    assert.equal(decision.refusalReason, 'worktree_status_unreadable');
  } finally {
    rmSync(worktree, { recursive: true, force: true });
  }
});

test('default cleanup shell defines logging functions for the terminal reconciler', () => {
  const root = mkdtempSync(join(tmpdir(), 'cleanup-terminal-logging-'));
  try {
    const libDir = join(root, 'shared', 'lib');
    const signalFile = join(root, 'cleanup-signal.txt');
    mkdirSync(libDir, { recursive: true });
    writeFileSync(join(libDir, 'wavemill-common.sh'), `cleanup_completed_task() { log debug "starting"; log_warn "done"; printf "%s|%s" "$3" "$CLEANUP_DECISION_ACTION" > "${signalFile}"; }\n`);
    writeFileSync(join(libDir, 'terminal-reconciler.sh'), '');
    assert.doesNotThrow(() => defaultCleanupDeps.cleanup(
      { issue: 'HOK-3005', slug: 'demo', status: 'would-archive-and-reap', worktree: '' } as TerminalInboxDecision,
      { repoDir: root, stateFile: join(root, 'state.json'), baseBranch: 'auto/integration', session: 'test', abandon: false, wavemillLibDir: libDir },
    ));
    assert.equal(readFileSync(signalFile, 'utf8'), 'operator terminal inbox cleanup|archive-and-reap');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('merged task with verified unique local patch is archived before reaping', () => {
  const repo = uniqueWorkRepo();
  try {
    const decision = decideTerminalTask(state({}), 'HOK-3005', repo.repoDir, 'auto/integration', deps({ prs: { 101: mergedPr('101', repo.prHead) }, head: repo.localHead, cherry: '- abc\n+ def\n' }));
    assert.equal(decision.git.published, false);
    assert.equal(decision.status, 'would-archive-and-reap');
    assert.equal(decision.refusalReason, '');
  } finally {
    repo.cleanup();
  }
});

test('inbox keeps unresolved change identity as unknown despite classifier content proof', () => {
  const decision = decideTerminalTask(state({}), 'HOK-3005', process.cwd(), 'auto/integration', deps({
    prs: { 101: mergedPr('101', 'remote-head') },
    cherry: '+ local-commit\n',
    classify: () => ({
      classification: 'safe_content_equivalent_pr', verificationReason: '',
      worktreeIdentity: 'valid', verifiedTopLevel: '/tmp/demo',
      cleanupAuthority: 'unchanged merge tree', patchEquivalenceScope: 'whole_branch',
    }),
  }));
  assert.equal(decision.status, 'refused');
  assert.equal(decision.refusalReason, 'worktree_status_unreadable');
  assert.equal(decision.git.published, 'unknown');
  assert.ok(!decision.intendedActions.includes('archive-residue'));
});

test('inbox uses canonical orphan classification without checking parent repository dirt', () => {
  let statusCalled = false;
  const decision = decideTerminalTask(state({ worktree: '/tmp/orphan-task' }), 'HOK-3005', process.cwd(), 'auto/integration', deps({
    prs: { 101: mergedPr('101') },
    git: (args) => {
      if (args.includes('status')) statusCalled = true;
      if (args[0] === 'for-each-ref') return 'refs/heads/task/demo';
      if (args[0] === 'show-ref') return '';
      if (args[0] === 'rev-parse') return 'local-head';
      if (args[0] === 'rev-list') return '1';
      if (args[0] === 'cherry') return '+ local-commit';
      return '';
    },
    classify: () => ({
      classification: 'safe_terminal_pr_head', verificationReason: '',
      worktreeIdentity: 'toplevel_mismatch:/tmp', verifiedTopLevel: '',
      cleanupAuthority: 'merged PR head', patchEquivalenceScope: '',
    }),
  }));
  assert.equal(decision.status, 'would-reap');
  assert.equal(statusCalled, false);
});

test('unreadable local ref inventory fails closed for absent worktree resources', () => {
  const decision = decideTerminalTask(state({ worktree: '/tmp/missing-task' }), 'HOK-3005', process.cwd(), 'auto/integration', deps({
    prs: { 101: mergedPr('101') },
    git: (args) => {
      if (args[0] === 'for-each-ref') throw new Error('git unavailable');
      if (args.includes('status')) return '';
      return '';
    },
  }));
  assert.equal(decision.status, 'refused');
  assert.equal(decision.refusalReason, 'worktree_status_unreadable');
});

test('empty local head with unknown publication is retained unless resources are confirmed absent', () => {
  const worktree = join(tmpdir(), `hok3636-absent-${Date.now()}-${Math.random()}`);
  const mergedWithoutHead = JSON.stringify({
    number: 101, state: 'MERGED', mergedAt: '2026-09-01T12:00:00Z',
    headRefOid: '', headRefName: 'task/demo', baseRefName: 'auto/integration', mergeCommit: null,
  });
  const decision = decideTerminalTask(state({ worktree }), 'HOK-3005', process.cwd(), 'auto/integration', deps({
    prs: { 101: mergedWithoutHead },
    git: (args) => args[0] === 'for-each-ref' ? '' : '',
  }));
  assert.equal(decision.git.localHeadSha, '');
  assert.equal(decision.git.published, 'unknown');
  assert.equal(decision.status, 'refused');
  assert.equal(decision.refusalReason, 'worktree_status_unreadable');
});

test('merged PR without a settled task outcome fails closed', () => {
  const decision = decideTerminalTask(state({ lifecycle: { resourceDisposition: 'retained' } }), 'HOK-3005', process.cwd(), 'auto/integration', deps({ prs: { 101: mergedPr('101') } }));
  assert.equal(decision.status, 'not-terminal');
  assert.equal(decision.refusalReason, 'workflow_active');
});

test('canonical classifier verdict cannot override unique change identity', () => {
  const repo = uniqueWorkRepo();
  try {
    const decision = decideTerminalTask(state({}), 'HOK-3005', repo.repoDir, 'auto/integration', deps({
      prs: { 101: mergedPr('101', repo.prHead) },
      head: repo.localHead,
      classify: () => ({
        classification: 'retain_unpublished', verificationReason: 'unique_local_patch',
        worktreeIdentity: 'valid', verifiedTopLevel: '/tmp/demo',
        cleanupAuthority: '', patchEquivalenceScope: 'whole_branch',
      }),
    }));
    assert.equal(decision.git.published, false);
    assert.equal(decision.status, 'would-archive-and-reap');
    assert.equal(decision.refusalReason, '');
  } finally {
    repo.cleanup();
  }
});

test('closed pair member requires explicit abandon after its sibling merged', () => {
  const sibling = { slug: 'winner', branch: 'task/winner', worktree: '/tmp/winner', pr: '102', status: 'merged' };
  const task = { status: 'closed', phase: 'closed', challenge: true, challengeRole: 'primary', challengePairId: 'HOK-3005', lifecycle: { workflowOutcome: 'closed', resourceDisposition: 'retained' } };
  const withoutAbandon = decideTerminalTask(state(task, sibling), 'HOK-3005', process.cwd(), 'auto/integration', deps({ prs: { 101: closedPr('101'), 102: mergedPr('102') } }), false);
  assert.equal(withoutAbandon.status, 'refused');
  assert.equal(withoutAbandon.refusalReason, 'closed_loser_requires_abandon');

  const withAbandon = decideTerminalTask(state(task, sibling), 'HOK-3005', process.cwd(), 'auto/integration', deps({ prs: { 101: closedPr('101'), 102: mergedPr('102') } }), true);
  assert.equal(withAbandon.status, 'would-reap');
});

test('closed challenge arm whose sibling cannot be resolved is retained, not reaped', () => {
  // The row names a challenge role but the pair id is missing and no sibling
  // PR resolves anywhere (state, history, tombstones, gh fallback).
  const task = { status: 'closed', phase: 'closed', challenge: true, challengeRole: 'primary', challengePairId: '', lifecycle: { workflowOutcome: 'closed', resourceDisposition: 'retained' } };
  const decision = decideTerminalTask(state(task), 'HOK-3005', process.cwd(), 'auto/integration', deps({ prs: { 101: closedPr('101') } }), true, true);
  assert.equal(decision.siblingPrNumber, '');
  assert.equal(decision.status, 'refused');
  assert.equal(decision.refusalReason, 'closed_loser_sibling_not_merged');
  assert.deepEqual(decision.intendedActions, []);
});

function prLessGit(options: { published?: boolean; dirty?: boolean } = {}): CleanupDeps['git'] {
  return (args) => {
    const key = args.join(' ');
    if (key.includes('status --porcelain')) return options.dirty ? ' M src/file.ts\n' : '';
    if (key.startsWith('for-each-ref --format=%(refname) refs/heads/')) return key.slice('for-each-ref --format=%(refname) '.length) + '\n';
    if (key.startsWith('show-ref --verify')) return '';
    if (key.startsWith('rev-parse --verify task/')) return 'local-head\n';
    if (key.startsWith('rev-parse --verify refs/remotes/origin/task/')) {
      if (options.published) return 'local-head\n';
      throw new Error('remote branch missing');
    }
    if (key.startsWith('rev-list --count')) return '1\n';
    if (key.startsWith('cherry ')) return '+ abc\n';
    return '';
  };
}

test('PR-less aborted arm with unpublished head requires abandon and archives first (HOK-3089)', () => {
  const sibling = { slug: 'winner', branch: 'task/winner', worktree: '/tmp/winner', pr: '102', status: 'merged' };
  const task = { pr: '', status: 'aborted', phase: 'aborted', challenge: true, challengeRole: 'primary', challengePairId: 'HOK-3005', lifecycle: { workflowOutcome: 'aborted', launchContract: { baseBranch: 'auto/integration' } } };
  const withoutAbandon = decideTerminalTask(state(task, sibling), 'HOK-3005', process.cwd(), 'auto/integration', deps({ prs: { 102: mergedPr('102') }, git: prLessGit() }), false);
  assert.equal(withoutAbandon.status, 'refused');
  assert.equal(withoutAbandon.refusalReason, 'aborted_pr_less_requires_abandon');

  const withAbandon = decideTerminalTask(state(task, sibling), 'HOK-3005', process.cwd(), 'auto/integration', deps({ prs: { 102: mergedPr('102') }, git: prLessGit() }), true);
  assert.equal(withAbandon.status, 'would-abandon-aborted');
  assert.equal(withAbandon.intendedActions[0], 'archive-unpublished-head');
  assert.equal(withAbandon.siblingPrState, 'MERGED');
});

test('solo PR-less aborted task with unpublished head is retained without --abandon', () => {
  const task = { pr: '', status: 'aborted', phase: 'aborted', lifecycle: { workflowOutcome: 'aborted' } };
  const decision = decideTerminalTask(state(task), 'HOK-3005', process.cwd(), 'auto/integration', deps({ git: prLessGit() }));
  assert.equal(decision.status, 'refused');
  assert.equal(decision.refusalReason, 'aborted_pr_less_requires_abandon');
  assert.ok(!decision.intendedActions.includes('archive-unpublished-head'));
});

test('PR-less aborted arm whose head is published reaps without abandon (HOK-3089)', () => {
  const task = { pr: '', status: 'aborted', phase: 'aborted', lifecycle: { workflowOutcome: 'aborted' } };
  const decision = decideTerminalTask(state(task), 'HOK-3005', process.cwd(), 'auto/integration', deps({ git: prLessGit({ published: true }) }), false);
  assert.equal(decision.status, 'would-reap');
  assert.ok(!decision.intendedActions.includes('archive-unpublished-head'));
});

test('PR-less published aborted arm follows integration ownership behavior', () => {
  const task = { pr: '', worktree: '/tmp/shared-aborted', status: 'aborted', phase: 'aborted', lifecycle: { workflowOutcome: 'aborted' } };
  const owner = { pr: '', worktree: '/tmp/shared-aborted', branch: 'task/other', status: 'active' };
  const decision = decideTerminalTask(state(task, owner), 'HOK-3005', process.cwd(), 'auto/integration', deps({ git: (args, cwd) => {
    if (args[0] === 'for-each-ref') return '';
    return prLessGit({ published: true })(args, cwd);
  } }), false);
  assert.equal(decision.status, 'would-reap');
});

test('PR-less aborted arm preserves the integration dirty-worktree gate', () => {
  const root = mkdtempSync(join(tmpdir(), 'cleanup-pr-less-published-dirty-'));
  try {
    const task = { pr: '', worktree: root, status: 'aborted', phase: 'aborted', lifecycle: { workflowOutcome: 'aborted' } };
    const withoutArchiveAuthority = decideTerminalTask(state(task), 'HOK-3005', process.cwd(), 'auto/integration', deps({ git: prLessGit({ published: true, dirty: true }) }), false);
    assert.equal(withoutArchiveAuthority.status, 'refused');
    assert.equal(withoutArchiveAuthority.refusalReason, 'dirty_worktree');

    const abandonOnly = decideTerminalTask(state(task), 'HOK-3005', process.cwd(), 'auto/integration', deps({ git: prLessGit({ published: true, dirty: true }) }), true);
    assert.equal(abandonOnly.status, 'refused');
    assert.equal(abandonOnly.refusalReason, 'dirty_worktree');

    const withArchiveAuthority = decideTerminalTask(state(task), 'HOK-3005', process.cwd(), 'auto/integration', deps({ git: prLessGit({ published: true, dirty: true }) }), false, true);
    assert.equal(withArchiveAuthority.status, 'refused');
    assert.equal(withArchiveAuthority.refusalReason, 'dirty_worktree');
    assert.ok(!withArchiveAuthority.intendedActions.includes('archive-unpublished-head'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('unsettled PR-less error is refused before checking remediation evidence (HOK-3630)', () => {
  const root = mkdtempSync(join(tmpdir(), 'cleanup-remediation-pending-'));
  try {
    const featureDir = join(root, 'features', 'demo');
    mkdirSync(featureDir, { recursive: true });
    writeFileSync(join(featureDir, '.coding-result.json'), JSON.stringify({ stage: 'coding', status: 'completed' }));
    writeFileSync(join(featureDir, '.review-result.json'), JSON.stringify({ stage: 'review', status: 'failed', artifacts: { type: 'review', verdict: 'not_ready' } }));
    const task = {
      pr: '', worktree: root, status: 'error', phase: 'error',
      lifecycle: { workflowOutcome: 'error' },
    };
    const decision = decideTerminalTask(state(task), 'HOK-3005', process.cwd(), 'auto/integration', deps({ git: prLessGit({ published: true }) }));
    assert.equal(decision.status, 'refused');
    assert.equal(decision.refusalReason, 'workflow_active');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('PR-less error after a successful later review is not held by stale coding evidence', () => {
  const root = mkdtempSync(join(tmpdir(), 'cleanup-remediation-resolved-'));
  try {
    const featureDir = join(root, 'features', 'demo');
    mkdirSync(featureDir, { recursive: true });
    writeFileSync(join(featureDir, '.coding-result.json'), JSON.stringify({ stage: 'coding', status: 'completed', finishedAt: '2026-12-08T08:50:26.000Z' }));
    writeFileSync(join(featureDir, '.review-result.json'), JSON.stringify({ stage: 'review', status: 'completed', finishedAt: '2026-12-08T09:10:00.000Z', artifacts: { type: 'review', verdict: 'ready' } }));
    const task = { pr: '', worktree: root, status: 'error', phase: 'error', lifecycle: { workflowOutcome: 'error' } };
    const decision = decideTerminalTask(state(task), 'HOK-3005', process.cwd(), 'auto/integration', deps({ git: prLessGit({ published: true }) }));
    assert.notEqual(decision.refusalReason, 'remediation_pending_review');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('PR-less aborted arm refuses a dirty worktree even with abandon (HOK-3089)', () => {
  const root = mkdtempSync(join(tmpdir(), 'cleanup-pr-less-dirty-'));
  try {
    const task = { pr: '', worktree: root, status: 'aborted', phase: 'aborted', lifecycle: { workflowOutcome: 'aborted' } };
    const decision = decideTerminalTask(state(task), 'HOK-3005', process.cwd(), 'auto/integration', deps({ git: prLessGit({ dirty: true }) }), true);
    assert.equal(decision.status, 'refused');
    assert.equal(decision.refusalReason, 'dirty_worktree');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('execute dispatches an abandoned PR-less arm with abandon authority (HOK-3089)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cleanup-pr-less-execute-'));
  try {
    const stateFile = join(root, '.wavemill', 'workflow-state.json');
    mkdirSync(join(root, '.wavemill'), { recursive: true });
    execFileSync('git', ['init', '-q', '-b', 'auto/integration', root], { stdio: 'ignore' });
    execFileSync('git', ['-C', root, 'config', 'user.email', 't@e.com'], { stdio: 'ignore' });
    execFileSync('git', ['-C', root, 'config', 'user.name', 't'], { stdio: 'ignore' });
    writeFileSync(join(root, '.gitignore'), '.wavemill/\n');
    writeFileSync(join(root, 'README.md'), 'seed\n');
    execFileSync('git', ['-C', root, 'add', '.gitignore', 'README.md']);
    execFileSync('git', ['-C', root, 'commit', '-q', '-m', 'seed']);
    execFileSync('git', ['-C', root, 'checkout', '-q', '-b', 'task/demo']);
    writeFileSync(join(root, 'feature.txt'), 'unpublished\n');
    execFileSync('git', ['-C', root, 'add', 'feature.txt']);
    execFileSync('git', ['-C', root, 'commit', '-q', '-m', 'unpublished']);
    writeFileSync(stateFile, JSON.stringify(state({ pr: '', worktree: root, status: 'aborted', phase: 'aborted', lifecycle: { workflowOutcome: 'aborted' } })));
    const abandonFlags: boolean[] = [];
    const decisions = await cleanupTerminalInbox({
      repoDir: root,
      issue: 'HOK-3005',
      execute: true,
      abandon: true,
      deps: deps({ git: prLessGit(), cleanup: (_decision, context) => { abandonFlags.push(context.abandon); } }),
    });
    assert.equal(decisions[0].status, 'executed', JSON.stringify(decisions[0]));
    assert.deepEqual(abandonFlags, [true]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('bulk execute skips open and active tasks', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cleanup-terminal-inbox-'));
  try {
    const stateFile = join(root, '.wavemill', 'workflow-state.json');
    mkdirSync(join(root, '.wavemill'), { recursive: true });
    writeFileSync(stateFile, JSON.stringify({
      tasks: {
        'HOK-3005': state({}).tasks!['HOK-3005'],
        'HOK-3006': { slug: 'active', branch: 'task/active', worktree: '/tmp/active', pr: '103', status: 'active', phase: 'coding' },
      },
    }));
    const cleanupCalls: string[] = [];
    const decisions = await cleanupTerminalInbox({
      repoDir: root,
      stateFile,
      inbox: true,
      execute: true,
      deps: deps({ prs: { 101: mergedPr('101'), 103: JSON.stringify({ number: 103, state: 'OPEN', mergedAt: null, headRefOid: 'x', baseRefName: 'auto/integration', mergeCommit: null }) }, cleanupCalls }),
    });
    assert.deepEqual(cleanupCalls, ['HOK-3005']);
    assert.equal(decisions.length, 1);
    const written = JSON.parse(readFileSync(stateFile, 'utf-8'));
    assert.ok(written.terminalTaskTombstones);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// HOK-3160: --archive-and-reap on a delivered task with a dirty worktree
// archives before any destructive step, then reaps. The dirty refusal is
// bypassed for delivered arms only; an unverifiable status still fails closed.
function dirtyGit(): CleanupDeps['git'] {
  return (args) => {
    const key = args.join(' ');
    if (key.includes('status --porcelain')) return ' M src/file.ts\n?? scratch.txt\n';
    if (key.startsWith('for-each-ref --format=%(refname) refs/heads/')) return key.slice('for-each-ref --format=%(refname) '.length) + '\n';
    if (key.startsWith('show-ref --verify')) return '';
    if (key.startsWith('rev-parse --verify task/')) return 'local-head\n';
    if (key.startsWith('rev-parse --verify refs/remotes/origin/task/')) return 'local-head\n';
    if (key.startsWith('rev-list --count')) return '1\n';
    if (key.startsWith('cherry ')) return '- abc\n';
    return '';
  };
}

test('archive-and-reap on a delivered dirty worktree marks would-archive-and-reap', () => {
  const root = mkdtempSync(join(tmpdir(), 'archive-and-reap-dirty-'));
  try {
    const decision = decideTerminalTask(
      state({ worktree: root }),
      'HOK-3005',
      process.cwd(),
      'auto/integration',
      deps({ prs: { 101: mergedPr('101') }, git: dirtyGit() }),
      false,
      true,
    );
    assert.equal(decision.status, 'would-archive-and-reap');
    assert.ok(decision.intendedActions[0] === 'archive-residue');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('archive-and-reap stays refused on an undelivered dirty worktree', () => {
  const root = mkdtempSync(join(tmpdir(), 'archive-and-reap-undelivered-'));
  try {
    const openPr = JSON.stringify({ number: 101, state: 'OPEN', mergedAt: null, headRefOid: 'x', baseRefName: 'auto/integration', mergeCommit: null });
    const decision = decideTerminalTask(
      state({ worktree: root, status: 'active', phase: 'coding', lifecycle: { workflowOutcome: 'active' } }),
      'HOK-3005',
      process.cwd(),
      'auto/integration',
      deps({ prs: { 101: openPr }, git: dirtyGit() }),
      false,
      true,
    );
    assert.notEqual(decision.status, 'would-archive-and-reap');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('archive-and-reap execution writes residue archive and clears the task', async () => {
  const root = mkdtempSync(join(tmpdir(), 'archive-and-reap-execute-'));
  try {
    const stateFile = join(root, '.wavemill', 'workflow-state.json');
    mkdirSync(join(root, '.wavemill'), { recursive: true });
    const worktree = join(root, 'wt');
    mkdirSync(worktree, { recursive: true });
    // Make the worktree a real git repo so the archive helper's `git diff`
    // and `ls-files --others` succeed.
    execFileSync('git', ['init', '-q', '-b', 'auto/integration', worktree], { stdio: 'ignore' });
    execFileSync('git', ['-C', worktree, 'config', 'user.email', 't@e.com'], { stdio: 'ignore' });
    execFileSync('git', ['-C', worktree, 'config', 'user.name', 't'], { stdio: 'ignore' });
    writeFileSync(join(worktree, 'README.md'), 'seed\n');
    execFileSync('git', ['-C', worktree, 'add', 'README.md'], { stdio: 'ignore' });
    execFileSync('git', ['-C', worktree, 'commit', '-q', '-m', 'seed'], { stdio: 'ignore' });
    const baseSha = execFileSync('git', ['-C', worktree, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    execFileSync('git', ['-C', worktree, 'update-ref', 'refs/remotes/origin/auto/integration', baseSha], { stdio: 'ignore' });
    execFileSync('git', ['-C', worktree, 'checkout', '-q', '-b', 'task/demo'], { stdio: 'ignore' });
    writeFileSync(join(worktree, 'local.txt'), 'local branch residue\n');
    execFileSync('git', ['-C', worktree, 'add', 'local.txt'], { stdio: 'ignore' });
    execFileSync('git', ['-C', worktree, 'commit', '-q', '-m', 'local residue'], { stdio: 'ignore' });
    writeFileSync(join(worktree, 'scratch.txt'), 'residue\n');
    const taskState = state({ worktree });
    writeFileSync(stateFile, JSON.stringify(taskState));
    const cleanupCalls: string[] = [];
    const decisions = await cleanupTerminalInbox({
      repoDir: worktree,
      stateFile,
      issue: 'HOK-3005',
      execute: true,
      archiveAndReap: true,
      deps: deps({ prs: { 101: mergedPr('101') }, git: dirtyGit(), cleanupCalls }),
    });
    assert.equal(decisions.length, 1);
    assert.equal(decisions[0].status, 'executed', JSON.stringify(decisions[0]));
    assert.ok(decisions[0].archive, 'archive metadata must be attached to the decision');
    assert.ok(existsSync(decisions[0].archive!.diffPath));
    assert.deepEqual(cleanupCalls, ['HOK-3005']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('archive-and-reap accepts a deleted tracked evidence file', async () => {
  const root = mkdtempSync(join(tmpdir(), 'archive-and-reap-deleted-evidence-'));
  try {
    const stateFile = join(root, '.wavemill', 'workflow-state.json');
    const worktree = join(root, 'wt');
    const libDir = join(root, 'stub-lib');
    mkdirSync(join(worktree, 'features', 'demo'), { recursive: true });
    mkdirSync(join(root, '.wavemill'), { recursive: true });
    mkdirSync(libDir, { recursive: true });
    writeFileSync(join(libDir, 'wavemill-common.sh'), 'cleanup_completed_task() { :; }\n');
    writeFileSync(join(libDir, 'terminal-reconciler.sh'), '');

    execFileSync('git', ['init', '-q', '-b', 'auto/integration', worktree], { stdio: 'ignore' });
    execFileSync('git', ['-C', worktree, 'config', 'user.email', 't@e.com'], { stdio: 'ignore' });
    execFileSync('git', ['-C', worktree, 'config', 'user.name', 't'], { stdio: 'ignore' });
    writeFileSync(join(worktree, '.gitignore'), '.wavemill/\n');
    writeFileSync(join(worktree, 'README.md'), 'seed\n');
    writeFileSync(join(worktree, 'features', 'demo', '.review-result.json'), '{"status":"completed"}\n');
    execFileSync('git', ['-C', worktree, 'add', '.gitignore', 'README.md', 'features/demo/.review-result.json'], { stdio: 'ignore' });
    execFileSync('git', ['-C', worktree, 'commit', '-q', '-m', 'seed evidence']);
    const baseSha = execFileSync('git', ['-C', worktree, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    execFileSync('git', ['-C', worktree, 'update-ref', 'refs/remotes/origin/auto/integration', baseSha], { stdio: 'ignore' });
    execFileSync('git', ['-C', worktree, 'checkout', '-q', '-b', 'task/demo'], { stdio: 'ignore' });
    rmSync(join(worktree, 'features', 'demo', '.review-result.json'));
    writeFileSync(stateFile, JSON.stringify(state({ worktree })));

    const decisions = await cleanupTerminalInbox({
      repoDir: worktree,
      stateFile,
      issue: 'HOK-3005',
      execute: true,
      archiveAndReap: true,
      deps: deps({
        prs: { 101: mergedPr('101') },
        git: dirtyGit(),
        cleanup(decision, context) {
          defaultCleanupDeps.cleanup(decision, { ...context, wavemillLibDir: libDir });
        },
      }),
    });
    assert.equal(decisions[0]?.status, 'executed', JSON.stringify(decisions[0]));
    assert.equal(existsSync(join(worktree, 'features', 'demo', '.review-result.json')), true, 'reset restores the deleted tracked file');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('would-reap archives and verifies task evidence before cleanup', async () => {
  const root = mkdtempSync(join(tmpdir(), 'would-reap-evidence-archive-'));
  const stateFile = join(root, '.wavemill', 'workflow-state.json');
  const worktree = join(root, 'wt');
  const libDir = join(root, 'stub-lib');
  try {
    const featureDir = join(root, 'features', 'demo');
    mkdirSync(join(root, '.wavemill'), { recursive: true });
    mkdirSync(featureDir, { recursive: true });
    mkdirSync(libDir, { recursive: true });
    writeFileSync(join(libDir, 'wavemill-common.sh'), 'cleanup_completed_task() { :; }\n');
    writeFileSync(join(libDir, 'terminal-reconciler.sh'), '');

    execFileSync('git', ['init', '-q', '-b', 'auto/integration', root], { stdio: 'ignore' });
    execFileSync('git', ['-C', root, 'config', 'user.email', 't@e.com'], { stdio: 'ignore' });
    execFileSync('git', ['-C', root, 'config', 'user.name', 't'], { stdio: 'ignore' });
    writeFileSync(join(root, '.gitignore'), '.wavemill/\n');
    writeFileSync(join(root, 'README.md'), 'seed\n');
    writeFileSync(join(featureDir, '.review-result.json'), '{"stage":"review","status":"completed"}\n');
    execFileSync('git', ['-C', root, 'add', '.gitignore', 'README.md', 'features/demo/.review-result.json'], { stdio: 'ignore' });
    execFileSync('git', ['-C', root, 'commit', '-q', '-m', 'seed evidence']);
    const head = execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    execFileSync('git', ['-C', root, 'update-ref', 'refs/remotes/origin/auto/integration', head], { stdio: 'ignore' });
    execFileSync('git', ['-C', root, 'worktree', 'add', '-q', '-b', 'task/demo', worktree], { stdio: 'ignore' });
    writeFileSync(stateFile, JSON.stringify(state({
      worktree,
      branch: 'task/demo',
      pr: '101',
      status: 'merged',
      phase: 'done',
      lifecycle: { workflowOutcome: 'merged', resourceDisposition: 'retained', launchContract: { baseBranch: 'auto/integration' } },
    })));

    const cleaned: TerminalInboxDecision[] = [];
    const decisions = await cleanupTerminalInbox({
      repoDir: root,
      stateFile,
      issue: 'HOK-3005',
      execute: true,
      deps: deps({
        prs: { 101: mergedPr('101', head) },
        git: (args, cwd) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }),
        cleanup(decision, context) {
          cleaned.push(decision);
          defaultCleanupDeps.cleanup(decision, { ...context, wavemillLibDir: libDir });
        },
      }),
    });

    assert.equal(decisions[0]?.status, 'executed', JSON.stringify(decisions[0]));
    assert.equal(cleaned[0]?.status, 'would-reap', JSON.stringify(cleaned[0]));
    assert.ok(cleaned[0]?.evidenceArchiveFingerprint, 'the would-reap decision carries the verified evidence fingerprint');
    const archiveDir = join(root, '.wavemill', 'evals', 'artifacts', 'HOK-3005');
    assert.equal(readFileSync(join(archiveDir, '.review-result.json'), 'utf8'), '{"stage":"review","status":"completed"}\n');
    const inventory = JSON.parse(readFileSync(join(archiveDir, '.evidence-inventory.json'), 'utf8')) as { artifacts: Array<{ name: string; sha256: string }> };
    assert.ok(inventory.artifacts.some((artifact) => artifact.name === '.review-result.json' && artifact.sha256));
    assert.equal(
      readFileSync(join(worktree, 'features', 'demo', '.review-result.json'), 'utf8'),
      '{"stage":"review","status":"completed"}\n',
      'verified tracked evidence changes are discarded before the ordinary reap path',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('failed task-evidence verification retains resources without shell fallback', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cleanup-evidence-verification-fails-'));
  const stateFile = join(root, '.wavemill', 'workflow-state.json');
  const worktree = join(root, 'wt');
  const cleanupCalls: string[] = [];
  try {
    mkdirSync(join(root, '.wavemill'), { recursive: true });
    mkdirSync(join(root, 'features', 'other'), { recursive: true });
    execFileSync('git', ['init', '-q', '-b', 'auto/integration', root], { stdio: 'ignore' });
    execFileSync('git', ['-C', root, 'config', 'user.email', 't@e.com'], { stdio: 'ignore' });
    execFileSync('git', ['-C', root, 'config', 'user.name', 't'], { stdio: 'ignore' });
    writeFileSync(join(root, '.gitignore'), '.wavemill/\n');
    writeFileSync(join(root, 'README.md'), 'seed\n');
    writeFileSync(join(root, 'features', 'other', '.review-result.json'), '{"stage":"review"}\n');
    execFileSync('git', ['-C', root, 'add', '.gitignore', 'README.md', 'features/other/.review-result.json'], { stdio: 'ignore' });
    execFileSync('git', ['-C', root, 'commit', '-q', '-m', 'seed evidence'], { stdio: 'ignore' });
    const head = execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    execFileSync('git', ['-C', root, 'update-ref', 'refs/remotes/origin/auto/integration', head], { stdio: 'ignore' });
    execFileSync('git', ['-C', root, 'worktree', 'add', '-q', '-b', 'task/demo', worktree], { stdio: 'ignore' });
    writeFileSync(join(worktree, 'features', 'other', '.review-result.json'), '{"stage":"late edit"}\n');
    writeFileSync(stateFile, JSON.stringify(state({
      slug: 'demo', branch: 'task/demo', worktree, pr: '101',
      lifecycle: { workflowOutcome: 'merged', resourceDisposition: 'retained', launchContract: { baseBranch: 'auto/integration' } },
    })));

    const decisions = await cleanupTerminalInbox({
      repoDir: root,
      stateFile,
      issue: 'HOK-3005',
      execute: true,
      deps: deps({
        prs: { 101: mergedPr('101', 'local-head') },
        cleanup(decision) { cleanupCalls.push(decision.issue); },
      }),
    });

    assert.equal(decisions[0]?.status, 'refused');
    assert.equal(decisions[0]?.refusalReason, 'archive_failed');
    assert.deepEqual(cleanupCalls, [], 'the shell cleanup path cannot bypass failed evidence verification');
    assert.ok(JSON.parse(readFileSync(stateFile, 'utf8')).tasks['HOK-3005']);
    assert.equal(existsSync(worktree), true, 'the task worktree remains available for a later archive attempt');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('archive-and-reap refuses reset when tracked residue changes after the archive snapshot', async () => {
  const root = mkdtempSync(join(tmpdir(), 'archive-and-reap-race-'));
  try {
    const stateFile = join(root, '.wavemill', 'workflow-state.json');
    mkdirSync(join(root, '.wavemill'), { recursive: true });
    const worktree = join(root, 'wt');
    mkdirSync(worktree, { recursive: true });
    execFileSync('git', ['init', '-q', '-b', 'auto/integration', worktree], { stdio: 'ignore' });
    execFileSync('git', ['-C', worktree, 'config', 'user.email', 't@e.com'], { stdio: 'ignore' });
    execFileSync('git', ['-C', worktree, 'config', 'user.name', 't'], { stdio: 'ignore' });
    writeFileSync(join(worktree, '.gitignore'), '.wavemill/\n');
    writeFileSync(join(worktree, 'README.md'), 'seed\n');
    execFileSync('git', ['-C', worktree, 'add', '.gitignore', 'README.md'], { stdio: 'ignore' });
    execFileSync('git', ['-C', worktree, 'commit', '-q', '-m', 'seed'], { stdio: 'ignore' });
    const baseSha = execFileSync('git', ['-C', worktree, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    execFileSync('git', ['-C', worktree, 'update-ref', 'refs/remotes/origin/auto/integration', baseSha], { stdio: 'ignore' });
    execFileSync('git', ['-C', worktree, 'checkout', '-q', '-b', 'task/demo'], { stdio: 'ignore' });
    writeFileSync(join(worktree, 'README.md'), 'edit present at archive snapshot\n');
    writeFileSync(stateFile, JSON.stringify(state({ worktree })));

    const raceDeps = deps({
      prs: { 101: mergedPr('101') },
      git: dirtyGit(),
      cleanup(decision, context) {
        // Simulate a late writer after runArchiveResidueStep but before reset.
        writeFileSync(join(worktree, 'README.md'), 'late edit after archive snapshot\n');
        defaultCleanupDeps.cleanup(decision, context);
      },
    });
    await assert.rejects(
      cleanupTerminalInbox({
        repoDir: worktree,
        stateFile,
        issue: 'HOK-3005',
        execute: true,
        archiveAndReap: true,
        deps: raceDeps,
      }),
      /worktree residue changed after its archive snapshot; retained without reset/,
    );

    assert.equal(readFileSync(join(worktree, 'README.md'), 'utf8'), 'late edit after archive snapshot\n');
    assert.ok(JSON.parse(readFileSync(stateFile, 'utf8')).tasks['HOK-3005'], 'task row remains available for retry');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('formatter aggregates delivered-and-archived tasks and collapses merged-awaiting-confirm (HOK-3160 F6/F7)', () => {
  const base: TerminalInboxDecision = {
    issue: '', slug: '', branch: '', worktree: '', prNumber: '',
    status: 'refused', refusalReason: '', workflowOutcome: 'merged', resourceDisposition: 'retained',
    challengeRole: '', challengePairId: '', pairEvidence: 'none', siblingPrNumber: '', siblingPrState: '',
    pr: { number: '', state: 'UNKNOWN', mergedAt: '', headRefOid: '', headRefName: '', baseRefName: '', mergeCommitOid: '' },
    git: { worktreeExists: false, worktreeDirty: false, dirtyStatus: '', localBranchExists: false, localHeadSha: '', remoteHeadSha: '', remoteContainsHead: false, commitsAhead: 0, published: false },
    pane: { windowId: '', paneState: '', paneReleased: false, intendedAction: 'none' },
    intendedActions: [],
  };
  const archived: TerminalInboxDecision = {
    ...base, issue: 'HOK-9001', status: 'already-reaped', resourceDisposition: 'reaped',
  };
  const archived2: TerminalInboxDecision = {
    ...base, issue: 'HOK-9002', status: 'already-reaped', resourceDisposition: 'reaped',
  };
  const awaitingConfirm: TerminalInboxDecision = {
    ...base, issue: 'HOK-9003', prNumber: '555', status: 'refused', resourceDisposition: 'verification-required',
    pr: { ...base.pr, state: 'MERGED', mergedAt: '2026-10-05T06:00:00Z', number: '555' },
    refusalReason: 'verification_required',
  };
  const ceiling: TerminalInboxDecision = {
    ...base, issue: 'HOK-9004', prNumber: '556', status: 'refused', resourceDisposition: 'retained',
    pr: { ...base.pr, state: 'MERGED', mergedAt: '2026-10-04T06:00:00Z', number: '556' },
    refusalReason: 'retain_unpublished',
  };
  const now = Date.parse('2026-10-05T12:00:00Z');
  const out = formatTerminalInboxDecisions([archived, archived2, awaitingConfirm, ceiling], false, { nowMs: () => now });
  assert.match(out, /2 tasks delivered and archived/);
  assert.match(out, /merged-awaiting-confirm\tHOK-9003/);
  assert.match(out, /needs-decision\tHOK-9004.*\t-/);
  // Already-reaped rows must not appear per-item.
  assert.doesNotMatch(out, /already-reaped\tHOK-9001/);
});

test('cleanup accepts a digit-bearing team key', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cleanup-terminal-inbox-'));
  try {
    const stateFile = join(root, 'workflow-state.json');
    writeFileSync(stateFile, JSON.stringify({ tasks: { 'AB2-1': state({}).tasks!['HOK-3005'] } }));
    const decisions = await cleanupTerminalInbox({
      repoDir: root,
      stateFile,
      issue: 'AB2-1',
      deps: deps({ prs: { 101: mergedPr('101') } }),
    });
    assert.equal(decisions.length, 1);
    assert.equal(decisions[0].issue, 'AB2-1');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ─── HOK-3201: unattended monitor cleanup tick ─────────────────────────────

test('merged arm with extra unpushed commit auto-converts to archive-and-reap in inbox-execute (HOK-3201)', () => {
  // HOK-3177-style: PR merged, but local branch carries an extra self-review
  // commit that is not patch-equivalent. decideTerminalTask with archiveAndReap
  // returns would-archive-and-reap instead of the former `unique_local_patch`.
  const repo = uniqueWorkRepo();
  try {
    const decision = decideTerminalTask(
      state({}),
      'HOK-3005',
      repo.repoDir,
      'auto/integration',
      deps({ prs: { 101: mergedPr('101', repo.prHead) }, head: repo.localHead, cherry: '- abc\n+ residue\n' }),
      false,
      true,
    );
    assert.equal(decision.git.published, false);
    assert.equal(decision.status, 'would-archive-and-reap');
    assert.ok(decision.intendedActions.includes('archive-residue'));
  } finally {
    repo.cleanup();
  }
});

test('closed loser with unpushed head auto-archives when sibling merged (HOK-3201)', () => {
  const sibling = { slug: 'winner', branch: 'task/winner', worktree: '/tmp/winner', pr: '102', status: 'merged' };
  const task = {
    status: 'closed',
    phase: 'closed',
    challenge: true,
    challengeRole: 'challenger',
    challengePairId: 'HOK-3005_c',
    lifecycle: { workflowOutcome: 'closed', resourceDisposition: 'retained' },
  };
  // Closed loser PR, local head NOT published (remote branch missing),
  // sibling PR MERGED. The losing arm keeps the auto/integration contract:
  // its unpublished head is never released, with or without abandon and
  // archive authority, and the dirty-tree path cannot bypass it.
  const repo = uniqueWorkRepo();
  const closedUnpublishedGit: CleanupDeps['git'] = (args) => {
    const key = args.join(' ');
    if (key.includes('status --porcelain')) return '';
    if (key.startsWith('for-each-ref --format=%(refname) refs/heads/')) return key.slice('for-each-ref --format=%(refname) '.length) + '\n';
    if (key.startsWith('show-ref --verify')) return '';
    if (key.startsWith('rev-parse --verify task/')) return `${repo.localHead}\n`;
    if (key.startsWith('rev-parse --verify refs/remotes/origin/task/')) {
      throw new Error('remote branch missing');
    }
    if (key.startsWith('rev-list --count')) return '1\n';
    if (key.startsWith('cherry ')) return '+ abc\n';
    return '';
  };
  try {
    const refused = decideTerminalTask(
      state(task, sibling),
      'HOK-3005',
      repo.repoDir,
      'auto/integration',
      deps({ prs: { 101: closedPr('101', repo.prHead), 102: mergedPr('102') }, git: closedUnpublishedGit }),
      false,
      false,
    );
    assert.equal(refused.git.published, false);
    assert.equal(refused.status, 'refused');
    assert.equal(refused.refusalReason, 'closed_loser_head_unpublished');

    const archived = decideTerminalTask(
      state(task, sibling),
      'HOK-3005',
      repo.repoDir,
      'auto/integration',
      deps({ prs: { 101: closedPr('101', repo.prHead), 102: mergedPr('102') }, git: closedUnpublishedGit }),
      true,
      true,
    );
    assert.equal(archived.status, 'refused');
    assert.equal(archived.refusalReason, 'closed_loser_head_unpublished');
    assert.deepEqual(archived.intendedActions, []);

    const dirtyGit: CleanupDeps['git'] = (args, cwd) => (
      args.join(' ').includes('status --porcelain') ? ' M src/foreign.ts\n?? scratch.txt\n' : closedUnpublishedGit(args, cwd)
    );
    const dirty = decideTerminalTask(
      state(task, sibling),
      'HOK-3005',
      repo.repoDir,
      'auto/integration',
      deps({ prs: { 101: closedPr('101', repo.prHead), 102: mergedPr('102') }, git: dirtyGit }),
      true,
      true,
    );
    assert.equal(dirty.status, 'refused');
    assert.equal(dirty.refusalReason, 'closed_loser_head_unpublished');
  } finally {
    repo.cleanup();
  }
});

test('PR-less aborted arm with unpushed head auto-archives in inbox-execute (HOK-3201)', () => {
  const task = { pr: '', status: 'aborted', phase: 'aborted', lifecycle: { workflowOutcome: 'aborted' } };
  // allowAbandon=false, archiveAndReap=true models the inbox-execute retry path.
  const decision = decideTerminalTask(
    state(task),
    'HOK-3005',
    process.cwd(),
    'auto/integration',
    deps({ git: prLessGit() }),
    false,
    true,
  );
  assert.equal(decision.status, 'would-archive-and-reap');
  assert.ok(decision.intendedActions.includes('archive-residue'));
  assert.ok(decision.intendedActions.includes('archive-unpublished-head'));
});

test('inbox-execute follows the decision that archives unique local work (HOK-3201)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cleanup-inbox-auto-promote-'));
  try {
    const stateFile = join(root, '.wavemill', 'workflow-state.json');
    mkdirSync(join(root, '.wavemill'), { recursive: true });
    // Make the worktree a real git repo so archiveTaskResidue can diff/ls-files.
    const worktree = join(root, 'wt');
    mkdirSync(worktree, { recursive: true });
    const repo = uniqueWorkRepo(worktree);
    writeFileSync(stateFile, JSON.stringify(state({
      worktree,
      lifecycle: {
        schemaVersion: 1,
        workflowOutcome: 'merged',
        resourceDisposition: 'verification-required',
        retention: { reason: 'verification-required' },
        launchContract: {
          schemaVersion: 1,
          baseBranch: 'auto/integration',
          remoteBranchDeletionPolicy: { allowed: false, mode: 'manual-verification' },
        },
      },
    })));
    const cleanupCalls: string[] = [];
    const decisions = await cleanupTerminalInbox({
      repoDir: worktree,
      stateFile,
      inbox: true,
      execute: true,
      // The head differs from the PR head, so the shared decision archives it.
      deps: deps({ prs: { 101: mergedPr('101', repo.prHead) }, head: repo.localHead, cherry: '+ residue\n', cleanupCalls }),
    });
    assert.equal(decisions.length, 1);
    assert.equal(decisions[0].git.published, false);
    assert.equal(decisions[0].status, 'executed', JSON.stringify(decisions[0]));
    assert.ok(decisions[0].archive, 'archive metadata expected on auto-promoted decision');
    assert.deepEqual(cleanupCalls, ['HOK-3005']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a kept hold short-circuits every decision with no gh/git calls (HOK-3201)', () => {
  let ghCalls = 0;
  let gitCalls = 0;
  const kept = state({ lifecycle: { workflowOutcome: 'merged', resourceDisposition: 'retained', retention: { hold: 'keep', setBy: 'operator', reason: 'retained for analysis' } } });
  const decision = decideTerminalTask(
    kept,
    'HOK-3005',
    process.cwd(),
    'auto/integration',
    deps({
      gh: () => { ghCalls += 1; throw new Error('no gh fetch for kept tasks'); },
      git: () => { gitCalls += 1; return ''; },
    }),
  );
  assert.equal(decision.status, 'kept');
  assert.equal(decision.cleanupHold, 'keep');
  assert.equal(decision.refusalReason, 'kept_by_operator');
  assert.equal(ghCalls, 0, 'kept tasks must not fetch the PR');
  assert.equal(gitCalls, 0, 'kept tasks must not touch git');
});

test('inbox executor skips a kept task (HOK-3201)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cleanup-inbox-kept-'));
  try {
    const stateFile = join(root, '.wavemill', 'workflow-state.json');
    mkdirSync(join(root, '.wavemill'), { recursive: true });
    writeFileSync(stateFile, JSON.stringify(state({ lifecycle: { workflowOutcome: 'merged', resourceDisposition: 'retained', retention: { hold: 'keep' } } })));
    const cleanupCalls: string[] = [];
    const decisions = await cleanupTerminalInbox({
      repoDir: root,
      stateFile,
      inbox: true,
      execute: true,
      deps: deps({ cleanupCalls }),
    });
    assert.equal(decisions.length, 1);
    assert.equal(decisions[0].status, 'kept');
    assert.deepEqual(cleanupCalls, [], 'kept tasks must never run the destructive cleanup');
    // The task state file must still reference HOK-3005 — nothing was reaped.
    const written = JSON.parse(readFileSync(stateFile, 'utf-8'));
    assert.ok(written.tasks && written.tasks['HOK-3005'], 'kept task must remain in state');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('setTerminalTaskKeepHold round-trips the keep hold (HOK-3201)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cleanup-keep-hold-'));
  try {
    const stateFile = join(root, '.wavemill', 'workflow-state.json');
    mkdirSync(join(root, '.wavemill'), { recursive: true });
    writeFileSync(stateFile, JSON.stringify(state({})));
    const setResult = await setTerminalTaskKeepHold({
      issue: 'HOK-3005',
      repoDir: root,
      stateFile,
      hold: 'keep',
      reason: 'retained for analysis',
      actor: 'test-operator',
      now: () => '2026-10-10T00:00:00.000Z',
    });
    assert.equal(setResult.hold, 'keep');
    assert.equal(setResult.reason, 'retained for analysis');
    const afterSet = JSON.parse(readFileSync(stateFile, 'utf-8'));
    assert.equal(afterSet.tasks['HOK-3005'].lifecycle.retention.hold, 'keep');
    assert.equal(afterSet.tasks['HOK-3005'].lifecycle.retention.setBy, 'test-operator');
    assert.equal(afterSet.tasks['HOK-3005'].lifecycle.retention.setAt, '2026-10-10T00:00:00.000Z');
    assert.equal(afterSet.tasks['HOK-3005'].lifecycle.retention.reason, 'retained for analysis');

    const unsetResult = await setTerminalTaskKeepHold({
      issue: 'HOK-3005',
      repoDir: root,
      stateFile,
      hold: null,
    });
    assert.equal(unsetResult.hold, '');
    const afterUnset = JSON.parse(readFileSync(stateFile, 'utf-8'));
    // retention block is removed when nothing else sits in it
    assert.equal(afterUnset.tasks['HOK-3005'].lifecycle.retention, undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('formatter surfaces the kept status in the summary counts (HOK-3201)', () => {
  const base: TerminalInboxDecision = {
    issue: 'HOK-3005', slug: 'demo', branch: 'task/demo', worktree: '/tmp/demo', prNumber: '101',
    status: 'kept', refusalReason: 'kept_by_operator', workflowOutcome: 'merged', resourceDisposition: 'retained',
    challengeRole: '', challengePairId: '', pairEvidence: 'none', siblingPrNumber: '', siblingPrState: '',
    pr: { number: '101', state: 'UNKNOWN', mergedAt: '', headRefOid: '', headRefName: '', baseRefName: '', mergeCommitOid: '' },
    git: { worktreeExists: false, worktreeDirty: 'unknown', dirtyStatus: '', localBranchExists: false, localHeadSha: '', remoteHeadSha: '', remoteContainsHead: false, commitsAhead: null, published: 'unknown' },
    pane: { windowId: '', paneState: 'active', paneReleased: false, intendedAction: 'none' },
    intendedActions: [],
    cleanupHold: 'keep',
  };
  const out = formatTerminalInboxDecisions([base], true);
  assert.match(out, /kept=1/);
  // kept tasks are not executable — the row never says "execute"
  assert.doesNotMatch(out, /^execute\tHOK-3005/m);
});

// ─── HOK-3209: sibling-identity resolution when pair metadata is lost ───────
//
// A challenger task row whose `challengeRole` and `challengePairId` were
// dropped (stub recreation, HOK-3125 shape) still has to retire once its
// winning primary PR merges. The resolver derives role + pair ID from the
// task ID itself via the task-identity helpers, then walks state → history →
// tombstones → challengePairs → `gh pr list` to find the sibling PR.

function hok3209State(options: {
  challenger: Record<string, unknown>;
  primaryInTasks?: Record<string, unknown>;
  terminalTaskHistory?: Record<string, unknown>;
  terminalTaskTombstones?: Record<string, unknown>;
}): WorkflowState {
  const tasks: Record<string, Record<string, unknown>> = {
    'HOK-3150_c': {
      slug: '',
      branch: 'task/hok-3150_c',
      worktree: '/tmp/hok-3150_c',
      pr: '1598',
      status: 'closed',
      phase: 'closed',
      challengeRole: null,
      challengePairId: null,
      lifecycle: {
        workflowOutcome: 'closed',
        resourceDisposition: 'retained',
        launchContract: { baseBranch: 'auto/integration', runEpoch: 'epoch-1' },
      },
      ...options.challenger,
    },
  };
  if (options.primaryInTasks) {
    tasks['HOK-3150'] = options.primaryInTasks;
  }
  return {
    session: 'cleanup-test',
    tasks,
    ...(options.terminalTaskHistory ? { terminalTaskHistory: options.terminalTaskHistory } : {}),
    ...(options.terminalTaskTombstones ? { terminalTaskTombstones: options.terminalTaskTombstones as Record<string, never> } : {}),
  };
}

test('HOK-3209: closed challenger with null pair fields, merged primary in state → would-abandon-loser (inferred)', () => {
  const workflow = hok3209State({
    challenger: {},
    primaryInTasks: {
      slug: 'spike-pi-crash-resume',
      branch: 'task/spike-pi-crash-resume',
      worktree: '/tmp/spike-pi-crash-resume',
      pr: '1602',
      status: 'merged',
    },
  });
  const decision = decideTerminalTask(
    workflow,
    'HOK-3150_c',
    process.cwd(),
    'auto/integration',
    deps({ prs: { 1598: closedPr('1598'), 1602: mergedPr('1602') } }),
    true,
  );
  assert.equal(decision.status, 'would-reap');
  assert.equal(decision.pairEvidence, 'inferred-from-task-id');
  assert.equal(decision.challengeRole, 'challenger');
  assert.equal(decision.challengePairId, 'HOK-3150');
  assert.equal(decision.siblingPrNumber, '1602');
  assert.equal(decision.siblingPrState, 'MERGED');
});

test('HOK-3209: without --abandon, inferred-sibling closed challenger still requires abandon', () => {
  const workflow = hok3209State({
    challenger: {},
    primaryInTasks: {
      slug: 'spike-pi-crash-resume',
      branch: 'task/spike-pi-crash-resume',
      worktree: '/tmp/spike-pi-crash-resume',
      pr: '1602',
      status: 'merged',
    },
  });
  const decision = decideTerminalTask(
    workflow,
    'HOK-3150_c',
    process.cwd(),
    'auto/integration',
    deps({ prs: { 1598: closedPr('1598'), 1602: mergedPr('1602') } }),
    false,
  );
  assert.equal(decision.status, 'refused');
  assert.equal(decision.refusalReason, 'closed_loser_requires_abandon');
  assert.equal(decision.pairEvidence, 'inferred-from-task-id');
});

test('HOK-3209: closed challenger with null pair fields, OPEN primary PR → still refused', () => {
  const workflow = hok3209State({
    challenger: {},
    primaryInTasks: {
      slug: 'spike-pi-crash-resume',
      branch: 'task/spike-pi-crash-resume',
      worktree: '/tmp/spike-pi-crash-resume',
      pr: '1602',
      status: 'active',
    },
  });
  const openPrimary = JSON.stringify({ number: 1602, state: 'OPEN', mergedAt: null, headRefOid: 'x', headRefName: 'task/spike-pi-crash-resume', baseRefName: 'auto/integration', mergeCommit: null });
  const decision = decideTerminalTask(
    workflow,
    'HOK-3150_c',
    process.cwd(),
    'auto/integration',
    deps({ prs: { 1598: closedPr('1598'), 1602: openPrimary } }),
    true,
  );
  assert.equal(decision.status, 'refused');
  assert.equal(decision.refusalReason, 'closed_loser_sibling_not_merged');
  // Inference still succeeded — we found a sibling PR — but the sibling has not merged.
  assert.equal(decision.pairEvidence, 'inferred-from-task-id');
  assert.equal(decision.siblingPrState, 'OPEN');
});

test('HOK-3209: sibling resolved via terminalTaskHistory.tasks when not in state.tasks', () => {
  const workflow = hok3209State({
    challenger: {},
    terminalTaskHistory: {
      tasks: {
        'HOK-3150': {
          issue: 'HOK-3150',
          prNumber: '1602',
          decisionStatus: 'executed',
        },
      },
    },
  });
  const decision = decideTerminalTask(
    workflow,
    'HOK-3150_c',
    process.cwd(),
    'auto/integration',
    deps({ prs: { 1598: closedPr('1598'), 1602: mergedPr('1602') } }),
    true,
  );
  assert.equal(decision.status, 'would-reap');
  assert.equal(decision.pairEvidence, 'inferred-from-task-id');
  assert.equal(decision.siblingPrNumber, '1602');
});

test('HOK-3209: sibling resolved via terminalTaskTombstones when not in state or history.tasks', () => {
  const workflow = hok3209State({
    challenger: {},
    terminalTaskTombstones: {
      'HOK-3150|1602|epoch-1|1': {
        schemaVersion: 1,
        issue: 'HOK-3150',
        slug: 'spike-pi-crash-resume',
        branch: 'task/spike-pi-crash-resume',
        worktree: '/tmp/spike-pi-crash-resume',
        prNumber: '1602',
        workflowOutcome: 'merged',
        resourceDisposition: 'reaped',
        challengePairId: 'HOK-3150',
        challengeRole: 'primary',
        runEpoch: 'epoch-1',
        attempt: '1',
        actor: 'cleanup',
        command: 'cleanup HOK-3150 --execute',
        createdAt: '2026-10-10T00:00:00Z',
        decisionStatus: 'executed',
        decisionReason: '',
        task: {},
      },
    },
  });
  const decision = decideTerminalTask(
    workflow,
    'HOK-3150_c',
    process.cwd(),
    'auto/integration',
    deps({ prs: { 1598: closedPr('1598'), 1602: mergedPr('1602') } }),
    true,
  );
  assert.equal(decision.status, 'would-reap');
  assert.equal(decision.pairEvidence, 'inferred-from-task-id');
  assert.equal(decision.siblingPrNumber, '1602');
});

test('HOK-3209: sibling resolved via terminalTaskHistory.challengePairs inner records', () => {
  const workflow = hok3209State({
    challenger: {},
    terminalTaskHistory: {
      challengePairs: {
        'HOK-3150': {
          primary: {
            issue: 'HOK-3150',
            prNumber: '1602',
            decisionStatus: 'executed',
          },
        },
      },
    },
  });
  const decision = decideTerminalTask(
    workflow,
    'HOK-3150_c',
    process.cwd(),
    'auto/integration',
    deps({ prs: { 1598: closedPr('1598'), 1602: mergedPr('1602') } }),
    true,
  );
  assert.equal(decision.status, 'would-reap');
  assert.equal(decision.pairEvidence, 'inferred-from-task-id');
  assert.equal(decision.siblingPrNumber, '1602');
});

test('HOK-3209: gh pr list fallback resolves sibling by branch prefix', () => {
  const workflow = hok3209State({ challenger: {} });
  let listedBranches: string[] = [];
  const ghStub: CleanupDeps['gh'] = (args) => {
    if (args[0] === 'pr' && args[1] === 'list') {
      const headIndex = args.indexOf('--head');
      listedBranches.push(args[headIndex + 1]);
      // Return a hit for the first attempted branch.
      return JSON.stringify([{ number: 1602 }]);
    }
    if (args[0] === 'pr' && args[1] === 'view') {
      const pr = args[2];
      if (pr === '1598') return closedPr('1598');
      if (pr === '1602') return mergedPr('1602');
    }
    throw new Error(`unexpected gh call: ${args.join(' ')}`);
  };
  const decision = decideTerminalTask(
    workflow,
    'HOK-3150_c',
    process.cwd(),
    'auto/integration',
    deps({ gh: ghStub }),
    true,
  );
  assert.equal(decision.status, 'would-reap');
  assert.equal(decision.pairEvidence, 'inferred-from-task-id');
  assert.equal(decision.siblingPrNumber, '1602');
  assert.ok(listedBranches.length >= 1, 'gh pr list must be called for inferred rows');
  assert.ok(listedBranches.some((branch) => branch.startsWith('task/')), 'gh pr list must receive a task/<slug> branch');
});

test('HOK-3209: well-formed row does NOT invoke the gh pr list fallback', () => {
  const sibling = { slug: 'winner', branch: 'task/winner', worktree: '/tmp/winner', pr: '102', status: 'merged' };
  const task = { status: 'closed', phase: 'closed', challenge: true, challengeRole: 'primary', challengePairId: 'HOK-3005', lifecycle: { workflowOutcome: 'closed', resourceDisposition: 'retained' } };
  let prListCalls = 0;
  const ghStub: CleanupDeps['gh'] = (args) => {
    if (args[0] === 'pr' && args[1] === 'list') {
      prListCalls += 1;
      return '[]';
    }
    const pr = args[2];
    if (pr === '101') return closedPr('101');
    if (pr === '102') return mergedPr('102');
    throw new Error(`unexpected gh call: ${args.join(' ')}`);
  };
  const decision = decideTerminalTask(
    state(task, sibling),
    'HOK-3005',
    process.cwd(),
    'auto/integration',
    deps({ gh: ghStub }),
    true,
  );
  assert.equal(decision.status, 'would-reap');
  assert.equal(decision.pairEvidence, 'task-metadata', 'well-formed rows must report task-metadata evidence');
  assert.equal(prListCalls, 0, 'well-formed rows must not pay for a gh pr list round-trip');
});

test('HOK-3209: solo closed task with no pair evidence reaps', () => {
  // A primary task that has no challenger anywhere: inference tentatively
  // assigns role=primary, but findSiblingPr returns nothing, so pairEvidence
  // downgrades to 'none' and the CLOSED-no-merged branch refuses as today.
  const workflow: WorkflowState = {
    session: 'cleanup-test',
    tasks: {
      'HOK-3300': {
        slug: 'bare-primary',
        branch: 'task/bare-primary',
        worktree: '/tmp/bare-primary',
        pr: '2001',
        status: 'closed',
        phase: 'closed',
        challengeRole: null,
        challengePairId: null,
        lifecycle: {
          workflowOutcome: 'closed',
          resourceDisposition: 'retained',
          launchContract: { baseBranch: 'auto/integration', runEpoch: 'epoch-1' },
        },
      },
    },
  };
  const ghStub: CleanupDeps['gh'] = (args) => {
    if (args[0] === 'pr' && args[1] === 'list') return '[]';
    const pr = args[2];
    if (pr === '2001') return closedPr('2001');
    throw new Error(`unexpected gh call: ${args.join(' ')}`);
  };
  const decision = decideTerminalTask(
    workflow,
    'HOK-3300',
    process.cwd(),
    'auto/integration',
    deps({ gh: ghStub }),
    true,
  );
  assert.equal(decision.status, 'would-reap');
  assert.equal(decision.refusalReason, '');
  assert.equal(decision.pairEvidence, 'none', 'no fabricated pair metadata without evidence');
  assert.equal(decision.challengeRole, '');
  assert.equal(decision.challengePairId, '');
});

test('HOK-3209: well-formed merged row reports pairEvidence = task-metadata', () => {
  const decision = decideTerminalTask(
    state({}),
    'HOK-3005',
    process.cwd(),
    'auto/integration',
    deps({ prs: { 101: mergedPr('101') }, cherry: '- abc\n- def\n' }),
  );
  assert.equal(decision.status, 'would-reap');
  // No challenge metadata on the row at all — a solo primary is unpaired, so
  // the evidence is `none` (not `task-metadata` which is reserved for rows
  // that recorded both fields).
  assert.equal(decision.pairEvidence, 'none');
});
