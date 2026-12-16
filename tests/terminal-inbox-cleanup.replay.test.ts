/**
 * HOK-3312 replay fixtures from 2026-10-22.
 *
 * The four Backstage "retained" rows that day are the invariant's regression
 * cases. Under the shared TS decider, each
 * one must produce an archive-and-reap (or reap) verdict — no `dirty_worktree`
 * / `live_agent` refusal survives for a terminal, delivered arm.
 *
 * - HOK-3292  — merged PR, REPL at `waiting:Notification` (idle), clean tree
 *               → `would-reap`.
 * - HOK-3230  — merged PR, REPL at `waiting:Notification`, dirty tree
 *               → `would-archive-and-reap`.
 * - HOK-3227_c — aborted challenger, primary merged, dirty tree
 *               → `would-archive-and-reap`.
 * - HOK-3221_c — same shape → `would-archive-and-reap`.
 *
 * Pure TS decider tests — no monitor loop. The golden journeys cover the
 * integration path end-to-end.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  cleanupTerminalInbox,
  decideTerminalTask,
  defaultCleanupDeps,
  type CleanupDeps,
  type TerminalInboxDecision,
  type WorkflowState,
} from '../shared/lib/terminal-inbox-cleanup.ts';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));

function assertRecordedTerminalCleanupReplay(fixtureDir: string, testName: string): void {
  const path = join(TEST_DIR, 'fixtures', 'incident-replay', 'real', fixtureDir, 'incident.json');
  const fixture = JSON.parse(readFileSync(path, 'utf8')) as { incident?: { metadata?: Record<string, unknown> } };
  assert.equal(fixture.incident?.metadata?.terminalCleanupReplay, testName, `${fixtureDir} must select this cleanup replay`);
}

type PrLike = {
  number: string;
  state: 'OPEN' | 'CLOSED' | 'MERGED' | 'UNKNOWN';
  mergedAt?: string;
  headRefOid?: string;
  headRefName?: string;
  baseRefName?: string;
  mergeCommitOid?: string;
};

type FixtureInputs = {
  issue: string;
  slug: string;
  branch: string;
  worktree: string;
  pr: PrLike;
  siblingPr?: PrLike;
  siblingIssue?: string;
  siblingTaskRetained?: boolean;
  // workflow-state lifecycle shape — role=aborted-arm maps to allowAbandon=true.
  role?: 'primary' | 'challenger';
  pairId?: string;
  workflowOutcome?: 'merged' | 'aborted' | 'closed' | 'running';
  // Git evidence the fake runner reports when asked.
  gitStatus?: string;           // porcelain output; empty = clean
  commitsAhead?: string;        // rev-list --count output
  cherryEquivalent?: boolean;   // true → cherry prints equivalent `-` only
  localHead?: string;
  remoteHead?: string;
  remoteContainsHead?: boolean;
};

type FixtureCase = {
  name: string;
  inputs: FixtureInputs;
  allowAbandon: boolean;
  expectedStatus: TerminalInboxDecision['status'];
};

function fixtureState(f: FixtureInputs): WorkflowState {
  const task: Record<string, unknown> = {
    slug: f.slug,
    branch: f.branch,
    worktree: f.worktree,
    pr: f.pr.number,
    windowId: '@42',
    status: f.workflowOutcome ?? (f.pr.state === 'MERGED' ? 'merged' : 'aborted'),
    phase: f.workflowOutcome === 'aborted' ? 'aborted' : 'done',
    lifecycle: {
      workflowOutcome: f.workflowOutcome ?? (f.pr.state === 'MERGED' ? 'merged' : 'aborted'),
      resourceDisposition: 'verification-required',
    },
  };
  if (f.role) task.challengeRole = f.role;
  if (f.pairId) task.challengePairId = f.pairId;
  const tasks: Record<string, unknown> = { [f.issue]: task };
  if (f.siblingIssue && f.siblingPr) {
    tasks[f.siblingIssue] = {
      slug: `${f.slug}-sibling`,
      branch: `task/${f.slug}-sibling`,
      worktree: `${f.worktree}-sibling`,
      pr: f.siblingPr.number,
      lifecycle: { workflowOutcome: 'merged', resourceDisposition: f.siblingTaskRetained ? 'retained' : 'reaped' },
    };
  }
  return { tasks } as WorkflowState;
}

function fixtureDeps(f: FixtureInputs): CleanupDeps {
  return {
    taskWorktreeStatus: () => 'registered',
    git(args) {
      // Walk the subcommand matrix the TS decider calls.
      if (args.includes('status')) {
        return f.gitStatus ?? '';
      }
      if (args.includes('show-ref')) {
        // Local branch exists.
        return '';
      }
      if (args.includes('rev-parse')) {
        // Called for local and remote head lookups.
        const target = args[args.length - 1];
        if (target.includes('refs/remotes/origin/')) return `${f.remoteHead ?? ''}\n`;
        return `${f.localHead ?? 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'}\n`;
      }
      if (args[0] === 'merge-base') {
        if (f.remoteContainsHead === true) return '';
        throw new Error('not an ancestor');
      }
      if (args.includes('rev-list')) {
        return `${f.commitsAhead ?? '0'}\n`;
      }
      if (args[0] === 'cherry') {
        return f.cherryEquivalent === true
          ? `- ${f.localHead ?? 'aa'}\n`
          : f.commitsAhead && f.commitsAhead !== '0'
            ? `+ ${f.localHead ?? 'aa'}\n`
            : '';
      }
      return '';
    },
    gh(args) {
      const prNumber = args[args[0] === 'pr' && args[1] === 'view' ? 2 : -1];
      const pr: PrLike | undefined =
        prNumber === f.pr.number ? f.pr : (f.siblingPr && prNumber === f.siblingPr.number ? f.siblingPr : undefined);
      if (!pr) throw new Error(`gh: no PR fixture for ${prNumber}`);
      return JSON.stringify({
        number: pr.number,
        state: pr.state,
        mergedAt: pr.mergedAt ?? null,
        headRefOid: pr.headRefOid ?? '',
        headRefName: pr.headRefName ?? `task/${f.slug}`,
        baseRefName: pr.baseRefName ?? 'auto/integration',
        mergeCommit: pr.mergeCommitOid ? { oid: pr.mergeCommitOid } : null,
      });
    },
    cleanup() { /* no-op; replay never executes */ },
    now() { return '2026-10-22T00:00:00Z'; },
  };
}

// Overrides for the fs-stat check: `collectGitEvidence` consults `existsSync`
// before running git. We can't inject that cleanly here, so each fixture
// claims an existing worktree path by using `__dirname`.
const WORKTREE = '/tmp/does-not-matter-for-replay';

const FIXTURES: FixtureCase[] = [
  {
    name: 'HOK-3292 — merged PR, idle REPL at waiting:Notification, clean tree → would-reap',
    allowAbandon: false,
    inputs: {
      issue: 'HOK-3292',
      slug: 'hok-3292',
      branch: 'task/hok-3292',
      worktree: WORKTREE,
      pr: {
        number: '1702',
        state: 'MERGED',
        mergedAt: '2026-10-22T12:00:00Z',
        headRefOid: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        baseRefName: 'auto/integration',
        mergeCommitOid: 'cccccccccccccccccccccccccccccccccccccccc',
      },
      workflowOutcome: 'merged',
      gitStatus: '',
      commitsAhead: '0',
      cherryEquivalent: true,
      localHead: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      remoteHead: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      remoteContainsHead: true,
    },
    expectedStatus: 'would-reap',
  },
  {
    name: 'HOK-3230 — merged PR, idle REPL, dirty tree → would-archive-and-reap',
    allowAbandon: false,
    inputs: {
      issue: 'HOK-3230',
      slug: 'hok-3230',
      branch: 'task/hok-3230',
      worktree: WORKTREE,
      pr: {
        number: '1703',
        state: 'MERGED',
        mergedAt: '2026-10-22T12:00:00Z',
        headRefOid: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
        baseRefName: 'auto/integration',
        mergeCommitOid: 'dddddddddddddddddddddddddddddddddddddddd',
      },
      workflowOutcome: 'merged',
      gitStatus: ' M src/file.ts\n?? extra.txt\n',
      commitsAhead: '0',
      cherryEquivalent: true,
      localHead: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      remoteHead: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      remoteContainsHead: true,
    },
    expectedStatus: 'would-archive-and-reap',
  },
  {
    name: 'HOK-3227_c — aborted challenger, sibling merged, dirty tree → would-archive-and-reap',
    allowAbandon: true,
    inputs: {
      issue: 'HOK-3227_c',
      slug: 'hok-3227-challenger',
      branch: 'task/hok-3227-challenger',
      worktree: WORKTREE,
      pr: {
        number: '1668c',
        state: 'CLOSED',
        headRefOid: 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee',
        baseRefName: 'auto/integration',
      },
      siblingPr: {
        number: '1668',
        state: 'MERGED',
        mergedAt: '2026-10-22T10:00:00Z',
        headRefOid: 'ffffffffffffffffffffffffffffffffffffffff',
        baseRefName: 'auto/integration',
        mergeCommitOid: '0000000000000000000000000000000000000001',
      },
      siblingIssue: 'HOK-3227',
      role: 'challenger',
      pairId: 'HOK-3227',
      workflowOutcome: 'aborted',
      gitStatus: ' M shared/lib/foo.ts\n',
      commitsAhead: '0',
      cherryEquivalent: true,
      localHead: 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee',
      remoteHead: 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee',
      remoteContainsHead: true,
    },
    expectedStatus: 'would-archive-and-reap',
  },
  {
    name: 'HOK-3221_c — aborted challenger, sibling merged, dirty tree → would-archive-and-reap',
    allowAbandon: true,
    inputs: {
      issue: 'HOK-3221_c',
      slug: 'hok-3221-challenger',
      branch: 'task/hok-3221-challenger',
      worktree: WORKTREE,
      pr: {
        number: '1681c',
        state: 'CLOSED',
        headRefOid: '1111111111111111111111111111111111111111',
        baseRefName: 'auto/integration',
      },
      siblingPr: {
        number: '1681',
        state: 'MERGED',
        mergedAt: '2026-10-22T11:00:00Z',
        headRefOid: '2222222222222222222222222222222222222222',
        baseRefName: 'auto/integration',
        mergeCommitOid: '3333333333333333333333333333333333333333',
      },
      siblingIssue: 'HOK-3221',
      role: 'challenger',
      pairId: 'HOK-3221',
      workflowOutcome: 'aborted',
      gitStatus: 'A  tools/added.ts\n',
      commitsAhead: '0',
      cherryEquivalent: true,
      localHead: '1111111111111111111111111111111111111111',
      remoteHead: '1111111111111111111111111111111111111111',
      remoteContainsHead: true,
    },
    expectedStatus: 'would-archive-and-reap',
  },
  {
    name: 'HOK-3545 — merged task with tracked review evidence → evidence archive then reap',
    allowAbandon: false,
    inputs: { issue: 'HOK-3545', slug: 'hok-3545', branch: 'task/hok-3545', worktree: WORKTREE,
      pr: { number: '1927', state: 'MERGED', mergedAt: '2026-12-09T00:00:00Z', headRefOid: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', baseRefName: 'auto/integration' },
      workflowOutcome: 'merged', gitStatus: ' M features/hok-3545/.review-result.json\n', localHead: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' },
    expectedStatus: 'would-reap',
  },
  {
    name: 'HOK-3605 — solo aborted task with closed published PR → reap',
    allowAbandon: false,
    inputs: { issue: 'HOK-3605', slug: 'hok-3605', branch: 'task/hok-3605', worktree: WORKTREE,
      pr: { number: '1962', state: 'CLOSED', headRefOid: 'dddddddddddddddddddddddddddddddddddddddd', baseRefName: 'auto/integration' },
      workflowOutcome: 'aborted', localHead: 'dddddddddddddddddddddddddddddddddddddddd', remoteHead: 'dddddddddddddddddddddddddddddddddddddddd', remoteContainsHead: true },
    expectedStatus: 'would-reap',
  },
];

describe('HOK-3312 replay — 2026-10-22 Backstage retained rows', () => {
  for (const fixture of FIXTURES) {
    it(fixture.name, () => {
      // The decider calls `existsSync(worktree)` before trusting the git
      // runner. Point at an existing path on the test host.
      const inputs = { ...fixture.inputs, worktree: TEST_DIR };
      const stateReal = fixtureState(inputs);
      const deps = fixtureDeps(inputs);
      const decision = decideTerminalTask(stateReal, inputs.issue, TEST_DIR, 'auto/integration', {
        deps,
        allowAbandon: fixture.allowAbandon,
      });
      assert.equal(
        decision.status,
        fixture.expectedStatus,
        `expected ${fixture.expectedStatus} but got ${decision.status}: ${decision.refusalReason || '-'}`,
      );
      if (fixture.expectedStatus === 'would-reap' || fixture.expectedStatus === 'would-archive-and-reap') {
        const abandonFlag = inputs.role && inputs.pr.state === 'CLOSED' ? ' --abandon' : '';
        assert.equal(decision.recommendedCommand, `wavemill cleanup ${inputs.issue}${abandonFlag} --execute`);
        assert.equal(decision.refusalReason, '');
      }
      // Negative invariant: a terminal, delivered arm must never surface
      // `dirty_worktree` / `live_agent` refusals under the shared decision.
      assert.notEqual(decision.refusalReason, 'dirty_worktree');
      assert.notEqual(decision.refusalReason, 'live-agent-process');
    });
  }

  it('keeps untracked owned evidence visible to terminal partitioning for evidence archival', () => {
    const inputs: FixtureInputs = {
      issue: 'HOK-3545', slug: 'hok-3545', branch: 'task/hok-3545', worktree: TEST_DIR,
      pr: { number: '1927', state: 'MERGED', mergedAt: '2026-12-09T00:00:00Z', headRefOid: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', baseRefName: 'auto/integration' },
      workflowOutcome: 'merged', gitStatus: '?? features/hok-3545/.review-result.json\n',
      localHead: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    };
    const decision = decideTerminalTask(fixtureState(inputs), inputs.issue, TEST_DIR, 'auto/integration', fixtureDeps(inputs));
    assert.equal(decision.git.dirtyStatus, inputs.gitStatus);
    assert.equal(decision.git.worktreeDirty, true, 'owned evidence is partitioned before the completion-gate filter');
    assert.equal(decision.status, 'would-reap');
    assert.ok(!decision.intendedActions.includes('archive-residue'));
  });

  it('archives untracked mill-owned output before terminal cleanup', () => {
    const inputs: FixtureInputs = {
      issue: 'HOK-3636', slug: 'hok-3636', branch: 'task/hok-3636', worktree: TEST_DIR,
      pr: { number: '3636', state: 'MERGED', mergedAt: '2026-12-15T00:00:00Z', headRefOid: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', baseRefName: 'auto/integration' },
      workflowOutcome: 'merged', gitStatus: '?? .wavemill/evals/prompt-registry.jsonl\n',
      localHead: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    };
    const decision = decideTerminalTask(fixtureState(inputs), inputs.issue, TEST_DIR, 'auto/integration', fixtureDeps(inputs));
    assert.equal(decision.git.worktreeDirty, false, 'completion-gate filtering keeps owned output out of task dirt');
    assert.equal(decision.status, 'would-archive-and-reap');
    assert.ok(decision.intendedActions.includes('archive-residue'));
  });

  it('refuses to reap an aborted task when its known PR lookup is unknown', () => {
    const inputs: FixtureInputs = {
      issue: 'HOK-3636', slug: 'hok-3636', branch: 'task/hok-3636', worktree: TEST_DIR,
      pr: { number: '3636', state: 'UNKNOWN' },
      workflowOutcome: 'aborted',
    };
    const decision = decideTerminalTask(
      fixtureState(inputs), inputs.issue, TEST_DIR, 'auto/integration',
      { deps: fixtureDeps(inputs) },
    );

    assert.equal(decision.status, 'refused');
    assert.equal(decision.refusalReason, 'pr_state_unverifiable');
  });

  it('does not treat a closed unmerged PR as terminal when the settled outcome is merged', () => {
    const inputs: FixtureInputs = {
      issue: 'HOK-3636', slug: 'hok-3636', branch: 'task/hok-3636', worktree: TEST_DIR,
      pr: { number: '3636', state: 'CLOSED' },
      workflowOutcome: 'merged',
    };
    const decision = decideTerminalTask(fixtureState(inputs), inputs.issue, TEST_DIR, 'auto/integration', fixtureDeps(inputs));

    assert.equal(decision.status, 'refused');
    assert.equal(decision.refusalReason, 'pr_state_unverifiable');
  });

  it('reaps a closed unmerged PR when the task settled as closed', () => {
    const inputs: FixtureInputs = {
      issue: 'HOK-3636', slug: 'hok-3636', branch: 'task/hok-3636', worktree: TEST_DIR,
      pr: { number: '3636', state: 'CLOSED', headRefOid: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' },
      workflowOutcome: 'closed',
      localHead: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      remoteHead: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      remoteContainsHead: true,
    };
    const decision = decideTerminalTask(fixtureState(inputs), inputs.issue, TEST_DIR, 'auto/integration', fixtureDeps(inputs));

    assert.equal(decision.status, 'would-reap');
    assert.equal(decision.refusalReason, '');
  });

  it('reaps a legacy closed task with a closed unmerged PR', () => {
    const inputs: FixtureInputs = {
      issue: 'HOK-3636', slug: 'hok-3636', branch: 'task/hok-3636', worktree: TEST_DIR,
      pr: { number: '3636', state: 'CLOSED', headRefOid: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' },
      localHead: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      remoteHead: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      remoteContainsHead: true,
    };
    const legacyState = fixtureState(inputs);
    const task = legacyState.tasks[inputs.issue]!;
    task.status = 'closed';
    task.phase = 'closed';
    delete task.lifecycle.workflowOutcome;
    const decision = decideTerminalTask(legacyState, inputs.issue, TEST_DIR, 'auto/integration', fixtureDeps(inputs));

    assert.equal(decision.status, 'would-reap');
    assert.equal(decision.refusalReason, '');
  });

  it('executes each replay fixture recommendation without refusing again', async () => {
    for (const fixture of FIXTURES) {
      const root = mkdtempSync(join(tmpdir(), 'terminal-cleanup-roundtrip-'));
      try {
        // Archive-and-reap fingerprints the real worktree. Keep this replay
        // isolated from concurrent tests that may write into the checkout.
        const worktree = join(root, 'task-worktree');
        mkdirSync(worktree);
        execFileSync('git', ['init', '-b', 'auto/integration', worktree], { stdio: 'ignore' });
        execFileSync('git', ['-C', worktree, 'config', 'user.name', 'Replay Test']);
        execFileSync('git', ['-C', worktree, 'config', 'user.email', 'replay-test@example.invalid']);
        writeFileSync(join(worktree, 'tracked.txt'), 'replay fixture\n');
        execFileSync('git', ['-C', worktree, 'add', 'tracked.txt']);
        execFileSync('git', ['-C', worktree, 'commit', '-m', 'replay fixture'], { stdio: 'ignore' });
        execFileSync('git', ['-C', worktree, 'update-ref', 'refs/remotes/origin/auto/integration', 'HEAD']);

        const inputs = { ...fixture.inputs, worktree };
        const state = fixtureState(inputs);
        writeFileSync(join(root, 'workflow-state.json'), JSON.stringify(state));
        const deps = fixtureDeps(inputs);
        const [dryRun] = await cleanupTerminalInbox({ repoDir: root, stateFile: 'workflow-state.json', issue: inputs.issue, abandon: fixture.allowAbandon, execute: false, deps });
        assert.ok(dryRun?.recommendedCommand, `${inputs.issue} dry run recommends the executable decision`);
        // A closed challenge-pair arm keeps its explicit abandon authority.
        const closedPairArm = Boolean(inputs.role) && inputs.pr.state === 'CLOSED';
        const expected = `wavemill cleanup ${inputs.issue}${closedPairArm ? ' --abandon' : ''} --execute`;
        assert.equal(dryRun.recommendedCommand, expected);
        const [, , commandIssue, ...flags] = dryRun.recommendedCommand.split(' ');
        assert.equal(flags.at(-1), '--execute');
        const executed = await cleanupTerminalInbox({ repoDir: root, stateFile: 'workflow-state.json', issue: commandIssue!, abandon: flags.includes('--abandon'), execute: true, deps });
        assert.equal(executed[0]?.status, 'executed', inputs.issue);
        assert.equal(executed[0]?.refusalReason, '', inputs.issue);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  });

  it('terminal-lifecycle aborted arm with dirt never fails with dirty_worktree', () => {
    // HOK-3312 invariant: for the monitor consumer, a terminal-lifecycle task
    // with real dirt collapses into `would-archive-and-reap` instead of
    // producing the pre-HOK-3312 `refused:dirty_worktree` wedge. The sibling
    // is solo, so the task outcome alone authorizes release after archiving.
    const inputs: FixtureInputs = {
      issue: 'HOK-9999_c',
      slug: 'hok-9999-challenger',
      branch: 'task/hok-9999-challenger',
      worktree: TEST_DIR,
      siblingIssue: 'HOK-9999',
      siblingPr: {
        number: '9999', state: 'MERGED', mergedAt: '2026-12-14T00:00:00Z',
        headRefOid: '5555555555555555555555555555555555555555', baseRefName: 'auto/integration',
      },
      pr: {
        number: '9999c',
        state: 'CLOSED',
        headRefOid: '4444444444444444444444444444444444444444',
        baseRefName: 'auto/integration',
      },
      workflowOutcome: 'aborted',
      gitStatus: ' M real.ts\n',
      commitsAhead: '1',
      cherryEquivalent: false,
      localHead: '4444444444444444444444444444444444444444',
      remoteHead: '4444444444444444444444444444444444444444',
      remoteContainsHead: true,
    };
    const state = fixtureState(inputs);
    const decision = decideTerminalTask(state, inputs.issue, TEST_DIR, 'auto/integration', {
      deps: fixtureDeps(inputs),
        allowAbandon: true,
    });
    assert.equal(decision.status, 'would-archive-and-reap');
    assert.notEqual(decision.refusalReason, 'dirty_worktree');
    assert.notEqual(decision.refusalReason, 'live-agent-process');
  });

  it('non-terminal lifecycle with dirt still refuses dirty_worktree (lifecycle gate)', () => {
    // An unsettled task is not terminal, even if its PR is closed; the outcome
    // must be settled before cleanup releases it.
    const inputs: FixtureInputs = {
      issue: 'HOK-8888',
      slug: 'hok-8888-primary',
      branch: 'task/hok-8888-primary',
      worktree: TEST_DIR,
      pr: {
        number: '8888',
        state: 'CLOSED',
        headRefOid: '5555555555555555555555555555555555555555',
        baseRefName: 'auto/integration',
      },
      workflowOutcome: 'running',
      gitStatus: ' M real.ts\n',
      commitsAhead: '1',
      cherryEquivalent: false,
      localHead: '5555555555555555555555555555555555555555',
      remoteHead: '5555555555555555555555555555555555555555',
      remoteContainsHead: true,
    };
    const state = fixtureState(inputs);
    const decision = decideTerminalTask(state, inputs.issue, TEST_DIR, 'auto/integration', {
      deps: fixtureDeps(inputs),
        allowAbandon: true,
    });
    assert.equal(decision.refusalReason, 'workflow_active');
  });
});

function initializeRealCleanupRepo(root: string): { head: string; base: string } {
  execFileSync('git', ['init', '-q', '-b', 'auto/integration', root]);
  execFileSync('git', ['-C', root, 'config', 'user.email', 'fixture@example.com']);
  execFileSync('git', ['-C', root, 'config', 'user.name', 'Fixture']);
  writeFileSync(join(root, 'README.md'), 'base\n');
  execFileSync('git', ['-C', root, 'add', 'README.md']);
  execFileSync('git', ['-C', root, 'commit', '-q', '-m', 'base']);
  const base = execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  execFileSync('git', ['-C', root, 'checkout', '-q', '-b', 'task/replay']);
  writeFileSync(join(root, 'change.txt'), 'published change\n');
  execFileSync('git', ['-C', root, 'add', 'change.txt']);
  execFileSync('git', ['-C', root, 'commit', '-q', '-m', 'published change']);
  const head = execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  execFileSync('git', ['-C', root, 'update-ref', 'refs/remotes/origin/auto/integration', base]);
  return { head, base };
}

/**
 * A replay "ends in reaped with an archive" when the executed decision wrote
 * its tombstone, the task evidence archive was verified before release, and
 * that archive is on disk under the repo's eval artifacts.
 */
function assertReapedWithArchive(repoDir: string, stateFile: string, decision: TerminalInboxDecision): void {
  assert.equal(decision.status, 'executed', decision.refusalReason);
  assert.ok(decision.evidenceArchiveFingerprint, 'the task evidence archive was verified before release');
  const archived = join(repoDir, '.wavemill', 'evals', 'artifacts', decision.issue, '.review-result.json');
  assert.ok(existsSync(archived), 'the task review evidence is archived on disk');
  const state = JSON.parse(readFileSync(stateFile, 'utf8')) as { terminalTaskHistory?: { tasks?: Record<string, { decisionStatus?: string }> } };
  const tombstone = state.terminalTaskHistory?.tasks?.[decision.issue];
  assert.ok(tombstone, 'the reap wrote a terminal tombstone');
}

async function executeRecommendedCleanup(repoDir: string, stateFile: string, issue: string, deps: CleanupDeps) {
  const [dryRun] = await cleanupTerminalInbox({ repoDir, stateFile, issue, execute: false, deps });
  assert.ok(dryRun?.recommendedCommand, `${issue} dry run recommends an executable decision`);
  const expected = `wavemill cleanup ${issue} --execute`;
  assert.equal(dryRun.recommendedCommand, expected);
  const [, , commandIssue, executeFlag] = dryRun.recommendedCommand.split(' ');
  assert.equal(executeFlag, '--execute');
  const [executed] = await cleanupTerminalInbox({ repoDir, stateFile, issue: commandIssue!, execute: true, deps });
  return executed;
}

it('HOK-3545 real classifier and decision archive tracked mill evidence', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hok3545-real-cleanup-'));
  const worktree = join(root, 'task-worktree');
  try {
    initializeRealCleanupRepo(root);
    writeFileSync(join(root, '.gitignore'), '.wavemill/\n');
    execFileSync('git', ['-C', root, 'add', '.gitignore']);
    execFileSync('git', ['-C', root, 'commit', '-q', '-m', 'ignore mill runtime state']);
    const evidence = join(root, 'features/hok-3545/.review-result.json');
    mkdirSync(dirname(evidence), { recursive: true });
    writeFileSync(evidence, '{"status":"completed"}\n');
    execFileSync('git', ['-C', root, 'add', 'features/hok-3545/.review-result.json']);
    execFileSync('git', ['-C', root, 'commit', '-q', '-m', 'review evidence']);
    const localHead = execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    execFileSync('git', ['-C', root, 'worktree', 'add', '-q', '-b', 'task/hok-3545', worktree, localHead]);
    const worktreeEvidence = join(worktree, 'features/hok-3545/.review-result.json');
    writeFileSync(worktreeEvidence, '{"status":"completed","edited":true}\n');
    const inputs: FixtureInputs = {
      issue: 'HOK-3545', slug: 'hok-3545', branch: 'task/hok-3545', worktree,
      pr: { number: '1927', state: 'MERGED', mergedAt: '2026-12-09T00:00:00Z', headRefOid: localHead, baseRefName: 'auto/integration' },
      workflowOutcome: 'merged',
    };
    let classifyCalls = 0;
    let cleanupCalls = 0;
    const deps: CleanupDeps = {
      ...defaultCleanupDeps,
      taskWorktreeStatus: () => 'registered',
      gh: () => JSON.stringify({ number: 1927, state: 'MERGED', mergedAt: '2026-12-09T00:00:00Z', headRefOid: localHead, headRefName: 'task/replay', baseRefName: 'auto/integration' }),
      classify(request, repoDir) { classifyCalls += 1; return defaultCleanupDeps.classify!(request, repoDir); },
      cleanup() { cleanupCalls += 1; }, now: () => '2026-12-15T00:00:00Z',
    };
    const statePath = join(root, '.wavemill', 'workflow-state.json');
    mkdirSync(dirname(statePath), { recursive: true });
    writeFileSync(statePath, JSON.stringify(fixtureState(inputs)));
    const decision = await executeRecommendedCleanup(root, statePath, inputs.issue, deps);
    assert.equal(classifyCalls, 2);
    assert.match(decision.git.dirtyStatus, / M features\/hok-3545\/.review-result\.json\n/);
    assertReapedWithArchive(root, statePath, decision);
    assert.equal(decision.archive?.path, undefined, 'tracked evidence uses the task-evidence inventory, not residue archiving');
    assert.ok(decision.evidenceArchiveFingerprint, 'the evidence inventory was verified before release');
    const archivedEvidence = join(root, '.wavemill/evals/artifacts/HOK-3545/.review-result.json');
    assert.equal(readFileSync(archivedEvidence, 'utf8'), '{"status":"completed","edited":true}\n');
    assert.equal(readFileSync(worktreeEvidence, 'utf8'), '{"status":"completed"}\n', 'tracked evidence is restored only after its archived bytes are verified');
    assert.equal(cleanupCalls, 1, 'the cleanup/reap executor ran without an operator touch');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }

});

it('does not let a stale duplicate row retain a terminal task with evidence-only dirt', () => {
  const fixture = FIXTURES.find(({ inputs }) => inputs.issue === 'HOK-3545')!;
  const inputs = { ...fixture.inputs, worktree: TEST_DIR };
  const state = fixtureState(inputs);
  state.tasks['HOK-OLD'] = { pr: inputs.pr.number, worktree: inputs.worktree, branch: 'task/old-copy' };
  const decision = decideTerminalTask(state, inputs.issue, TEST_DIR, 'auto/integration', {
    deps: fixtureDeps(inputs),
    allowAbandon: fixture.allowAbandon,
  });

  assert.equal(decision.status, 'would-reap');
  assert.equal(decision.refusalReason, '');
});

it('archives ignored mill-owned output bytes before terminal cleanup', async () => {
  const root = mkdtempSync(join(tmpdir(), 'terminal-cleanup-owned-output-'));
  try {
    initializeRealCleanupRepo(root);
    writeFileSync(join(root, '.gitignore'), '.wavemill/task-size-estimates.jsonl\n.wavemill/evals/\n');
    execFileSync('git', ['-C', root, 'add', '.gitignore']);
    execFileSync('git', ['-C', root, 'commit', '-q', '-m', 'ignore mill runtime output']);
    const head = execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    const output = join(root, '.wavemill/task-size-estimates.jsonl');
    mkdirSync(dirname(output), { recursive: true });
    writeFileSync(output, 'terminal-owned output bytes\n');
    const inputs: FixtureInputs = {
      issue: 'HOK-3636', slug: 'hok-3636', branch: 'task/replay', worktree: root,
      pr: { number: '3636', state: 'MERGED', mergedAt: '2026-12-15T00:00:00Z', headRefOid: head, baseRefName: 'auto/integration' },
      workflowOutcome: 'merged',
    };
    let classifyCalls = 0;
    let cleanupCalls = 0;
    const deps: CleanupDeps = {
      ...defaultCleanupDeps,
      taskWorktreeStatus: () => 'registered',
      gh: () => JSON.stringify({ number: 3636, state: 'MERGED', mergedAt: '2026-12-15T00:00:00Z', headRefOid: head, headRefName: 'task/replay', baseRefName: 'auto/integration' }),
      classify(request, repoDir) { classifyCalls += 1; return defaultCleanupDeps.classify!(request, repoDir); },
      cleanup() { cleanupCalls += 1; }, now: () => '2026-12-16T00:00:00Z',
    };
    const statePath = join(root, '.wavemill', 'workflow-state.json');
    mkdirSync(dirname(statePath), { recursive: true });
    writeFileSync(statePath, JSON.stringify(fixtureState(inputs)));

    const decision = await executeRecommendedCleanup(root, statePath, inputs.issue, deps);

    assert.equal(classifyCalls, 2);
    assert.match(decision.git.dirtyStatus, /!! \.wavemill\/task-size-estimates\.jsonl\n/);
    assert.equal(decision.status, 'executed');
    assert.ok(decision.archive?.path, 'ignored owned output was archived before cleanup ran');
    assert.equal(readFileSync(join(decision.archive!.path, 'untracked/.wavemill/task-size-estimates.jsonl'), 'utf8'), 'terminal-owned output bytes\n');
    assert.equal(cleanupCalls, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('HOK-3605 real classifier and decision reap a solo aborted closed PR', async () => {
  assertRecordedTerminalCleanupReplay(
    'hok3605-solo-aborted-closed-pr',
    'HOK-3605 real classifier and decision reap a solo aborted closed PR',
  );
  const root = mkdtempSync(join(tmpdir(), 'hok3605-real-cleanup-'));
  const worktree = join(root, 'task-worktree');
  try {
    const { head } = initializeRealCleanupRepo(root);
    // The task owns a registered linked worktree, as in production, so the
    // release path archives its evidence before reaping.
    execFileSync('git', ['-C', root, 'checkout', '-q', 'auto/integration']);
    execFileSync('git', ['-C', root, 'worktree', 'add', '-q', worktree, 'task/replay']);
    mkdirSync(join(worktree, 'features/hok-3605'), { recursive: true });
    writeFileSync(join(worktree, 'features/hok-3605/.review-result.json'), '{"status":"completed"}\n');
    const inputs: FixtureInputs = {
      issue: 'HOK-3605', slug: 'hok-3605', branch: 'task/replay', worktree,
      pr: { number: '1962', state: 'CLOSED', headRefOid: head, baseRefName: 'auto/integration' },
      workflowOutcome: 'aborted',
    };
    let classifyCalls = 0;
    let cleanupCalls = 0;
    const deps: CleanupDeps = {
      ...defaultCleanupDeps,
      taskWorktreeStatus: () => 'registered',
      gh: () => JSON.stringify({ number: 1962, state: 'CLOSED', mergedAt: null, headRefOid: head, headRefName: 'task/replay', baseRefName: 'auto/integration' }),
      classify(request, repoDir) { classifyCalls += 1; return defaultCleanupDeps.classify!(request, repoDir); },
      cleanup() { cleanupCalls += 1; }, now: () => '2026-12-15T00:00:00Z',
    };
    const statePath = join(root, '.wavemill', 'workflow-state.json');
    mkdirSync(dirname(statePath), { recursive: true });
    writeFileSync(statePath, JSON.stringify(fixtureState(inputs)));
    const decision = await executeRecommendedCleanup(root, statePath, inputs.issue, deps);
    assert.equal(classifyCalls, 2);
    assert.equal(decision.git.published, true);
    assertReapedWithArchive(root, statePath, decision);
    assert.equal(cleanupCalls, 1, 'the cleanup/reap executor ran without an operator touch');
    assert.notEqual(decision.refusalReason, 'closed_loser_sibling_not_merged');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('HOK-3480 change identity compares a real pre-rebase local copy against the PR head', async () => {
  assertRecordedTerminalCleanupReplay(
    'hok3480-merged-prerebase-local',
    'HOK-3480 change identity compares a real pre-rebase local copy against the PR head',
  );
  const root = mkdtempSync(join(tmpdir(), 'hok3480-change-identity-'));
  try {
    execFileSync('git', ['init', '-q', '-b', 'auto/integration', root]);
    execFileSync('git', ['-C', root, 'config', 'user.email', 'fixture@example.com']);
    execFileSync('git', ['-C', root, 'config', 'user.name', 'Fixture']);
    writeFileSync(join(root, 'README.md'), 'base\n');
    execFileSync('git', ['-C', root, 'add', 'README.md']);
    execFileSync('git', ['-C', root, 'commit', '-q', '-m', 'base']);
    const seed = execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    execFileSync('git', ['-C', root, 'checkout', '-q', '-b', 'task/pr-head']);
    writeFileSync(join(root, 'feature.txt'), 'published change\n');
    execFileSync('git', ['-C', root, 'add', 'feature.txt']);
    execFileSync('git', ['-C', root, 'commit', '-q', '-m', 'PR head']);
    const prHead = execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    execFileSync('git', ['-C', root, 'checkout', '-q', 'auto/integration']);
    execFileSync('git', ['-C', root, 'merge', '--squash', 'task/pr-head'], { stdio: 'ignore' });
    execFileSync('git', ['-C', root, 'commit', '-q', '-m', 'squash merged PR']);
    execFileSync('git', ['-C', root, 'checkout', '-q', '-b', 'task/hok-3480', seed]);
    writeFileSync(join(root, 'feature.txt'), 'published change\n');
    execFileSync('git', ['-C', root, 'add', 'feature.txt']);
    execFileSync('git', ['-C', root, 'commit', '-q', '-m', 'pre-rebase local copy']);
    execFileSync('git', ['-C', root, 'checkout', '-q', 'auto/integration']);
    const base = execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    execFileSync('git', ['-C', root, 'update-ref', 'refs/remotes/origin/auto/integration', base]);
    // The task owns a registered linked worktree whose HEAD is the pre-rebase
    // local copy, as in production, so release archives its evidence first.
    const worktree = join(root, 'task-worktree');
    execFileSync('git', ['-C', root, 'worktree', 'add', '-q', worktree, 'task/hok-3480']);
    mkdirSync(join(worktree, 'features/hok-3480'), { recursive: true });
    writeFileSync(join(worktree, 'features/hok-3480/.review-result.json'), '{"status":"completed"}\n');
    const inputs: FixtureInputs = {
      issue: 'HOK-3480', slug: 'hok-3480', branch: 'task/hok-3480', worktree,
      pr: { number: '1925', state: 'MERGED', mergedAt: '2026-12-09T00:00:00Z', headRefOid: prHead, baseRefName: 'auto/integration' },
      workflowOutcome: 'merged',
    };
    let classifyCalls = 0;
    let cleanupCalls = 0;
    const deps: CleanupDeps = {
      ...defaultCleanupDeps,
      taskWorktreeStatus: () => 'registered',
      gh: () => JSON.stringify({ number: 1925, state: 'MERGED', mergedAt: '2026-12-09T00:00:00Z', headRefOid: prHead, headRefName: 'task/pr-head', baseRefName: 'auto/integration', mergeCommit: { oid: base } }),
      classify: (request, repoDir) => { classifyCalls += 1; return defaultCleanupDeps.classify!(request, repoDir); },
      cleanup() { cleanupCalls += 1; }, now: () => '2026-12-15T00:00:00Z',
    };
    const statePath = join(root, '.wavemill', 'workflow-state.json');
    mkdirSync(dirname(statePath), { recursive: true });
    writeFileSync(statePath, JSON.stringify(fixtureState(inputs)));
    const decision = await executeRecommendedCleanup(root, statePath, inputs.issue, deps);
    assert.equal(classifyCalls, 2);
    assert.equal(decision.git.published, true, 'same patch identity is published despite different commit SHAs');
    assertReapedWithArchive(root, statePath, decision);
    assert.equal(cleanupCalls, 1, 'the cleanup/reap executor ran without an operator touch');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('HOK-3480 unique pre-rebase head archives and reaps only when change identity verifies it', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hok3480-unique-head-'));
  try {
    const { head: prHead } = initializeRealCleanupRepo(root);
    writeFileSync(join(root, 'residue.txt'), 'unpublished residue\n');
    execFileSync('git', ['-C', root, 'add', 'residue.txt']);
    execFileSync('git', ['-C', root, 'commit', '-q', '-m', 'unpublished residue']);
    const localHead = execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    const inputs: FixtureInputs = {
      issue: 'HOK-3480', slug: 'hok-3480', branch: 'task/replay', worktree: root,
      pr: { number: '1925', state: 'MERGED', mergedAt: '2026-12-09T00:00:00Z', headRefOid: prHead, baseRefName: 'auto/integration' },
      workflowOutcome: 'merged',
    };
    const statePath = join(root, '.wavemill', 'workflow-state.json');
    mkdirSync(dirname(statePath), { recursive: true });
    writeFileSync(statePath, JSON.stringify(fixtureState(inputs)));
    const gh = () => JSON.stringify({ number: 1925, state: 'MERGED', mergedAt: '2026-12-09T00:00:00Z', headRefOid: prHead, headRefName: 'task/replay', baseRefName: 'auto/integration' });
    const deps: CleanupDeps = { git: defaultCleanupDeps.git, now: () => '2026-12-15T00:00:00Z', taskWorktreeStatus: () => 'registered', gh, cleanup() {} };

    // Unresolvable identity (synthetic PR head) is not proof of unique work: retain.
    const unknownState = fixtureState({ ...inputs, pr: { ...inputs.pr, headRefOid: 'b'.repeat(40) } });
    const unknown = decideTerminalTask(unknownState, inputs.issue, root, 'auto/integration', { ...deps, gh: () => JSON.stringify({ ...JSON.parse(gh()), headRefOid: 'b'.repeat(40) }) });
    assert.equal(unknown.git.published, 'unknown');
    assert.equal(unknown.status, 'refused');
    assert.equal(unknown.refusalReason, 'worktree_status_unreadable');

    const [decision] = await cleanupTerminalInbox({ repoDir: root, stateFile: statePath, issue: inputs.issue, execute: true, deps });
    assert.equal(decision.git.localHeadSha, localHead);
    assert.equal(decision.git.published, false, 'change identity verifies the local head is unique work');
    assert.equal(decision.status, 'executed', decision.refusalReason);
    assert.ok(decision.archive?.bundlePath, 'the unique head is preserved in the residue bundle');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('detached task worktree HEAD is archived and reaped when its branch ref is absent', async () => {
  const root = mkdtempSync(join(tmpdir(), 'detached-terminal-cleanup-'));
  try {
    const { head, base } = initializeRealCleanupRepo(root);
    execFileSync('git', ['-C', root, 'checkout', '-q', '--detach', head]);
    execFileSync('git', ['-C', root, 'branch', '-D', 'task/replay'], { stdio: 'ignore' });
    const inputs: FixtureInputs = {
      issue: 'HOK-4000', slug: 'hok-4000', branch: 'task/replay', worktree: root,
      pr: { number: '4000', state: 'MERGED', mergedAt: '2026-12-15T00:00:00Z', headRefOid: base, baseRefName: 'auto/integration' },
      workflowOutcome: 'merged',
    };
    const statePath = join(root, '.wavemill', 'workflow-state.json');
    mkdirSync(dirname(statePath), { recursive: true });
    writeFileSync(statePath, JSON.stringify(fixtureState(inputs)));
    const [decision] = await cleanupTerminalInbox({ repoDir: root, stateFile: statePath, issue: inputs.issue, execute: true, deps: {
      git: defaultCleanupDeps.git,
      now: () => '2026-12-15T00:00:00Z',
      taskWorktreeStatus: () => 'registered',
      gh: () => JSON.stringify({ number: 4000, state: 'MERGED', mergedAt: '2026-12-15T00:00:00Z', headRefOid: base, headRefName: 'task/replay', baseRefName: 'auto/integration' }),
      cleanup() {},
    } });
    assert.equal(decision.git.localBranchExists, false);
    assert.equal(decision.git.localHeadSha, head);
    assert.equal(decision.git.published, false);
    assert.equal(decision.status, 'executed', decision.refusalReason);
    assert.ok(decision.archive?.bundlePath, 'the detached unique head is preserved in the residue bundle');
    const archiveRef = `refs/archive/wavemill/HOK-4000-${head.slice(0, 8)}`;
    assert.equal(execFileSync('git', ['-C', root, 'rev-parse', archiveRef], { encoding: 'utf8' }).trim(), head);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('closed aborted challenge task waits for its sibling to merge', () => {
  const inputs: FixtureInputs = {
    issue: 'HOK-4001_c', slug: 'hok-4001-challenger', branch: 'task/hok-4001-challenger', worktree: TEST_DIR,
    pr: { number: '4001c', state: 'CLOSED', headRefOid: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', baseRefName: 'auto/integration' },
    workflowOutcome: 'aborted',
  };
  const decision = decideTerminalTask(fixtureState(inputs), inputs.issue, TEST_DIR, 'auto/integration', fixtureDeps(inputs));
  assert.equal(decision.pairEvidence, 'inferred-from-task-id');
  assert.equal(decision.siblingPrState, 'UNKNOWN');
  assert.equal(decision.status, 'refused');
  assert.equal(decision.refusalReason, 'closed_loser_sibling_not_merged');
});

it('closed challenge arm with a recorded role but unresolved sibling stays retained', () => {
  // The row names its challenge role but no pair id, and no sibling PR
  // resolves, so pair evidence downgrades to 'none'. The role alone still
  // requires the sibling to merge before this closed arm is released.
  const inputs: FixtureInputs = {
    issue: 'HOK-4002', slug: 'hok-4002', branch: 'task/hok-4002', worktree: TEST_DIR,
    pr: { number: '4002', state: 'CLOSED', headRefOid: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', baseRefName: 'auto/integration' },
    workflowOutcome: 'aborted', role: 'primary',
    localHead: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  };
  const decision = decideTerminalTask(fixtureState(inputs), inputs.issue, TEST_DIR, 'auto/integration', fixtureDeps(inputs));
  assert.equal(decision.pairEvidence, 'none');
  assert.equal(decision.challengeRole, 'primary');
  assert.equal(decision.status, 'refused');
  assert.equal(decision.refusalReason, 'closed_loser_sibling_not_merged');
});

it('closed challenge loser still waits for its sibling to merge', () => {
  const inputs: FixtureInputs = {
    issue: 'HOK-4001_c', slug: 'hok-4001-challenger', branch: 'task/hok-4001-challenger', worktree: TEST_DIR,
    pr: { number: '4001c', state: 'CLOSED', headRefOid: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', baseRefName: 'auto/integration' },
    workflowOutcome: 'closed',
  };
  const decision = decideTerminalTask(fixtureState(inputs), inputs.issue, TEST_DIR, 'auto/integration', fixtureDeps(inputs));
  assert.equal(decision.pairEvidence, 'inferred-from-task-id');
  assert.equal(decision.siblingPrState, 'UNKNOWN');
  assert.equal(decision.refusalReason, 'closed_loser_sibling_not_merged');
});
