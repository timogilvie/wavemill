import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import {
  collectBehindBaseTargets,
  formatBehindBaseLine,
  runBehindBaseSweep,
} from './behind-base-sweep.ts';
import { decideBehindBase, isMergeReadyHead, refreshIfBehind } from './promotion-controller.ts';
import { buildWorkflowState } from '../../tests/lib/task-builder.ts';

const BASE = 'auto/integration';
const BRANCH = 'task/hok-3787';
const roots: string[] = [];
after(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }); });

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf-8',
    env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@e.x', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@e.x' },
  }).trim();
}

/** A bare origin with a base and a pushed task branch; `worktree` is the task checkout. */
function makeWorld() {
  const root = mkdtempSync(join(tmpdir(), 'behind-base-'));
  roots.push(root);
  const origin = join(root, 'origin.git');
  git(root, 'init', '-q', '--bare', '--initial-branch', BASE, origin);
  const seed = join(root, 'seed');
  git(root, 'clone', '-q', origin, seed);
  git(seed, 'checkout', '-q', '-b', BASE);
  writeFileSync(join(seed, 'base.txt'), 'base\n');
  git(seed, 'add', '.');
  git(seed, 'commit', '-q', '-m', 'base');
  git(seed, 'push', '-q', 'origin', BASE);
  const worktree = join(root, 'worktree');
  git(root, 'clone', '-q', '-b', BASE, origin, worktree);
  git(worktree, 'checkout', '-q', '-b', BRANCH);
  writeFileSync(join(worktree, 'work.txt'), 'work\n');
  git(worktree, 'add', 'work.txt');
  git(worktree, 'commit', '-q', '-m', 'work');
  git(worktree, 'push', '-q', '-u', 'origin', BRANCH);
  const stateDir = join(worktree, 'features', 'hok-3787');
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(worktree, '.gitignore'), 'features/\n.wavemill/\n');
  const advanceBase = (file = 'advance.txt') => {
    writeFileSync(join(seed, file), 'advance\n');
    git(seed, 'add', '.');
    git(seed, 'commit', '-q', '-m', `advance ${file}`);
    git(seed, 'push', '-q', 'origin', BASE);
    return git(seed, 'rev-parse', 'HEAD');
  };
  return { root, origin, worktree, stateDir, head: () => git(worktree, 'rev-parse', 'HEAD'), advanceBase };
}

describe('decideBehindBase (HOK-3796)', () => {
  it('is contains-base at a head that has the base, behind once the base advances', async () => {
    const world = makeWorld();
    const head = world.head();
    const contained = await decideBehindBase({ repoDir: world.worktree, headSha: head, baseRef: BASE });
    assert.equal(contained.verdict, 'contains-base');
    assert.equal(isMergeReadyHead(contained, head), true);
    assert.equal(isMergeReadyHead(contained, 'another-head'), false);

    const baseTip = world.advanceBase();
    const behind = await decideBehindBase({ repoDir: world.worktree, headSha: head, baseRef: BASE, withDistance: true });
    assert.equal(behind.verdict, 'behind');
    assert.equal(behind.baseSha, baseTip);
    assert.equal(behind.distance?.behindBase, 1);
    assert.equal(isMergeReadyHead(behind, head), false);
  });

  it('is unknown on a fetch failure or any other git exit, never behind', async () => {
    const failing = (code: number, match: string) => (cmd: string) => {
      if (!cmd.includes(match)) return '';
      throw Object.assign(new Error('git failed'), { status: code });
    };
    const fetchFailed = await decideBehindBase({ repoDir: '/x', headSha: 'h', baseRef: BASE, git: failing(128, 'git fetch') });
    assert.deepEqual([fetchFailed.verdict, fetchFailed.reason], ['unknown', 'fetch-failed']);
    const gitError = await decideBehindBase({ repoDir: '/x', headSha: 'h', baseRef: BASE, git: failing(128, 'merge-base') });
    assert.deepEqual([gitError.verdict, gitError.reason], ['unknown', 'git-error:128']);
  });
});

describe('refreshIfBehind (HOK-3796)', () => {
  const refreshInput = (world: ReturnType<typeof makeWorld>) => ({
    repoDir: world.worktree, headSha: world.head(), baseRef: BASE, branch: BRANCH,
    stateDir: world.stateDir, issue: 'HOK-3787',
  });

  it('refreshes a behind head once, then is a noop', async () => {
    const world = makeWorld();
    const input = refreshInput(world);
    const baseTip = world.advanceBase();
    const refreshed = await refreshIfBehind(input);
    assert.equal(refreshed.outcome, 'refreshed');
    assert.notEqual(refreshed.newHeadSha, input.headSha);
    git(world.worktree, 'merge-base', '--is-ancestor', baseTip, refreshed.newHeadSha as string);
    assert.equal(git(world.origin, 'rev-parse', `refs/heads/${BRANCH}`), refreshed.newHeadSha);
    const again = await refreshIfBehind({ ...input, headSha: refreshed.newHeadSha as string });
    assert.deepEqual([again.outcome, again.decision.verdict], ['noop', 'contains-base']);
  });

  it('defers while an agent is in flight, on a dirty worktree and without a worktree', async () => {
    const world = makeWorld();
    const input = refreshInput(world);
    world.advanceBase();
    const inFlight = await refreshIfBehind({ ...input, agentInFlight: () => true });
    assert.deepEqual([inFlight.outcome, inFlight.reason], ['deferred', 'agent-in-flight']);
    writeFileSync(join(world.worktree, 'work.txt'), 'edited\n');
    const dirty = await refreshIfBehind(input);
    assert.deepEqual([dirty.outcome, dirty.reason], ['deferred', 'dirty-worktree']);
    git(world.worktree, 'checkout', '--', 'work.txt');
    const decision = await decideBehindBase({ repoDir: world.worktree, headSha: input.headSha, baseRef: BASE });
    const missing = await refreshIfBehind({ ...input, repoDir: join(world.root, 'gone'), decision });
    assert.deepEqual([missing.outcome, missing.reason], ['deferred', 'no-worktree']);
  });

  it('hands a conflicting base change to the conflict path without moving the head', async () => {
    const world = makeWorld();
    const input = refreshInput(world);
    world.advanceBase('work.txt');
    const conflicted = await refreshIfBehind(input);
    assert.equal(conflicted.outcome, 'conflict-handed-off');
    assert.equal(world.head(), input.headSha);
  });
});

describe('behind-base sweep: the #2021 replay (HOK-3796)', () => {
  it('refreshes a green, unlabelled, needs-user PR that GitHub calls MERGEABLE, with no operator touch', async () => {
    const world = makeWorld();
    const stale = world.head();
    const baseTip = world.advanceBase();
    const state = buildWorkflowState({
      'HOK-3787': { slug: 'hok-3787', branch: BRANCH, worktree: world.worktree, pr: '2021', phase: 'needs-user', status: 'needs-user' },
    });
    // The fake GitHub row: green, MERGEABLE (no conflicts) — and behind. GitHub's word is never consulted.
    const rows = [{ number: 2021, headRefName: BRANCH, headRefOid: stale, baseRefName: BASE, state: 'OPEN', mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN' }];
    const targets = collectBehindBaseTargets(state, rows, world.root);
    assert.deepEqual(targets.map((t) => [t.pr, t.issue]), [[2021, 'HOK-3787']]);

    const lines = await runBehindBaseSweep({
      repoDir: world.worktree, stateFile: join(world.root, 'workflow-state.json'), refresh: true, targets,
      agentInFlight: () => false,
    });
    assert.equal(lines.length, 1);
    assert.equal(lines[0].outcome, 'refreshed');
    assert.equal(lines[0].mergeReady, false);
    assert.match(formatBehindBaseLine(lines[0]), /^\[behind-base\] pr=2021 issue=HOK-3787 verdict=behind outcome=refreshed/);
    const newHead = git(world.origin, 'rev-parse', `refs/heads/${BRANCH}`);
    assert.notEqual(newHead, stale);
    git(world.worktree, 'merge-base', '--is-ancestor', baseTip, newHead);

    // Next pass at the new head: contains the base, nothing to do.
    const next = await runBehindBaseSweep({
      repoDir: world.worktree, stateFile: '', refresh: true,
      targets: targets.map((t) => ({ ...t, headSha: newHead })), agentInFlight: () => false,
    });
    assert.deepEqual([next[0].verdict, next[0].outcome, next[0].mergeReady], ['contains-base', 'noop', true]);
    // The move is the mill's own, recorded through the publication seam: no operator touch.
    const moves = readFileSync(join(world.stateDir, '.head-moves.jsonl'), 'utf-8').trim().split('\n').map((row) => JSON.parse(row));
    assert.deepEqual(moves.map((move) => [move.kind, move.actor, move.to]), [['base-merge', 'mill', newHead]]);
  });

  it('skips a PR that closes between listing and evaluation, with no refresh', async () => {
    const world = makeWorld();
    const stale = world.head();
    world.advanceBase();
    const targets = [{
      pr: 2021, issue: 'HOK-3787', branch: BRANCH, baseRef: BASE, headSha: stale,
      worktree: world.worktree, stateDir: world.stateDir, phase: 'needs-user',
    }];
    const lines = await runBehindBaseSweep({
      repoDir: world.worktree, stateFile: '', refresh: true, targets,
      agentInFlight: () => false, isPrClosed: () => true,
    });
    assert.deepEqual([lines[0].verdict, lines[0].outcome, lines[0].reason], ['behind', 'noop', 'pr-closed']);
    assert.equal(world.head(), stale);
  });

  it('covers a PR in every phase and skips PRs that are not task PRs', () => {
    const rows = [1, 2, 3, 4].map((n) => ({ number: n, headRefName: `task/t${n}`, headRefOid: `h${n}`, baseRefName: BASE, state: 'OPEN' }))
      .concat([{ number: 5, headRefName: 'feature/other', headRefOid: 'h5', baseRefName: BASE, state: 'OPEN' }]);
    const state = buildWorkflowState({
      'HOK-1': { slug: 't1', branch: 'task/t1', pr: '1', phase: 'ready' },
      'HOK-2': { slug: 't2', branch: 'task/t2', pr: '2', phase: 'needs-user' },
      'HOK-3': { slug: 't3', branch: 'task/t3', pr: '3', phase: 'review' },
      'HOK-4': { slug: 't4', branch: 'task/t4', pr: '', phase: 'coding' },
    });
    assert.deepEqual(collectBehindBaseTargets(state, rows, '/repo').map((t) => t.pr), [1, 2, 3, 4]);
  });
});
