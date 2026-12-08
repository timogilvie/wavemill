/**
 * HOK-3608 — incident replay for the HOK-3600 and HOK-3590 stage-exit incidents.
 *
 * Neither incident was recorded in `.wavemill/incidents/`, so the fixtures
 * under tests/fixtures/incident-replay/real/ were built by hand from the
 * Linear timelines (the hok3517-post-refusal-phase pattern). This test is the
 * replay oracle each fixture's `journeyNullReason` names: it rebuilds the
 * recorded uncommitted state in a temporary git repo and drives the real
 * `settleStageExit` with the parameters stored in the fixture metadata.
 *
 * Fails on pre-HOK-3602 code (no stage-exit-settle module); passes after it:
 *   HOK-3600: a ready/remediation give-up with uncommitted tracked files is
 *     archived and the worktree restored, so the base merge no longer fails
 *     with dirty-worktree on an unchanged tree.
 *   HOK-3590: a review/review-fix refusal with an uncommitted reviewer fix is
 *     archived with a context record, so the fix is copied before any discard
 *     and is never handed to the next coder as its own leftover.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, it } from 'node:test';
import os from 'node:os';

import { settleStageExit, type StageExitSettleInput, type StageOutcome } from './stage-exit-settle.ts';
import { appendHeadMove, type HeadMoveKind, type HeadMoveStage } from './head-move-record.ts';
import { loadIncidentFixture, type IncidentFixture } from './incident-fixture-converter.ts';

const __filename = fileURLToPath(import.meta.url);
const REAL_FIXTURES_DIR = resolve(dirname(__filename), '..', '..', 'tests', 'fixtures', 'incident-replay', 'real');

const HOK3600_FIXTURE = join(REAL_FIXTURES_DIR, 'hok3600-ready-repair-uncommitted-changes', 'incident.json');
const HOK3590_FIXTURE = join(REAL_FIXTURES_DIR, 'hok3590-reviewer-uncommitted-fix-discarded', 'incident.json');

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

let tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
  tempDirs = [];
});

interface ReplayRepo {
  worktreeDir: string;
  stateDir: string;
  publishedHead: string;
  slug: string;
  branch: string;
}

/**
 * Build a task worktree whose published head contains `trackedFiles`, with the
 * head recorded in the head-move record — the state both incidents started from.
 */
function makeIncidentRepo(issue: string, slug: string, trackedFiles: Record<string, string>): ReplayRepo {
  const tmpDir = mkdtempSync(join(os.tmpdir(), 'hok3608-replay-'));
  tempDirs.push(tmpDir);

  const remoteDir = join(tmpDir, 'origin.git');
  const worktreeDir = join(tmpDir, 'worktree');
  const stateDir = join(tmpDir, 'state');
  const branch = `task/${slug}`;

  execFileSync('git', ['init', '--bare', remoteDir], { stdio: 'ignore' });
  execFileSync('git', ['init', worktreeDir], { stdio: 'ignore' });
  git(worktreeDir, ['config', 'user.email', 'replay@example.invalid']);
  git(worktreeDir, ['config', 'user.name', 'HOK-3608 Replay']);
  git(worktreeDir, ['remote', 'add', 'origin', remoteDir]);

  writeFileSync(join(worktreeDir, 'base.txt'), 'base\n', 'utf-8');
  git(worktreeDir, ['add', 'base.txt']);
  git(worktreeDir, ['commit', '--no-verify', '-m', 'base commit']);
  git(worktreeDir, ['branch', '-M', 'auto/integration']);
  const baseSha = git(worktreeDir, ['rev-parse', 'HEAD']);
  git(worktreeDir, ['push', '-u', 'origin', 'auto/integration']);

  git(worktreeDir, ['switch', '-c', branch]);
  for (const [rel, content] of Object.entries(trackedFiles)) {
    const abs = join(worktreeDir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, 'utf-8');
  }
  git(worktreeDir, ['add', '-A']);
  git(worktreeDir, ['commit', '--no-verify', '-m', 'task head as published']);
  const publishedHead = git(worktreeDir, ['rev-parse', 'HEAD']);
  git(worktreeDir, ['push', '-u', 'origin', branch]);

  appendHeadMove(stateDir, {
    issue,
    from: baseSha,
    to: publishedHead,
    stage: 'coding',
    actor: 'agent',
    kind: 'coding',
  });

  return { worktreeDir, stateDir, publishedHead, slug, branch };
}

/** The settle input the incident's stage exit would have produced, from fixture metadata. */
function settleInputFromFixture(fixture: IncidentFixture, repo: ReplayRepo): StageExitSettleInput {
  const metadata = fixture.incident.metadata;
  return {
    worktreeDir: repo.worktreeDir,
    stateDir: repo.stateDir,
    repoDir: repo.worktreeDir,
    issue: fixture.initialState.task.issue,
    slug: repo.slug,
    branch: repo.branch,
    baseBranch: 'auto/integration',
    stage: metadata.stage as HeadMoveStage,
    kind: metadata.kind as HeadMoveKind,
    stageOutcome: metadata.stageOutcome as StageOutcome,
    // Both recorded incidents ran Codex stage agents (HOK-3517 sessions).
    agentAdapter: 'codex',
  };
}

describe('HOK-3600 replay — Ready repair gave up with uncommitted changes (fixture-driven)', () => {
  const fixture = loadIncidentFixture(HOK3600_FIXTURE);

  it('records the stage-exit parameters the settle step consumes', () => {
    const metadata = fixture.incident.metadata;
    assert.equal(metadata.stage, 'ready');
    assert.equal(metadata.kind, 'remediation');
    assert.equal(metadata.stageOutcome, 'give-up');
    assert.equal(metadata.uncommittedFileCount, 8);
    assert.equal(metadata.uncommittedFilesTracked, true);
    assert.equal(fixture.journey, null);
    assert.ok(fixture.journeyNullReason?.includes('stage-exit-settle-incident-replay.test.ts'));
  });

  it('archives the eight uncommitted tracked files and leaves a tree the base merge can use', () => {
    const fileCount = Number(fixture.incident.metadata.uncommittedFileCount);
    const files: Record<string, string> = {};
    for (let i = 1; i <= fileCount; i += 1) {
      files[`repair/file-${i}.ts`] = `export const original${i} = ${i};\n`;
    }
    const repo = makeIncidentRepo(fixture.initialState.task.issue, fixture.initialState.task.slug, files);

    // 18:47 EST: the agent stops with the repair attempt uncommitted.
    for (let i = 1; i <= fileCount; i += 1) {
      writeFileSync(join(repo.worktreeDir, `repair/file-${i}.ts`), `export const repaired${i} = ${i}; // unverified fix\n`, 'utf-8');
    }

    const result = settleStageExit(settleInputFromFixture(fixture, repo));

    assert.equal(result.status, 'archived', `expected archived, got ${result.status}: ${result.detail}`);
    assert.ok(result.archivePath, 'archivePath should be set');

    // The repair attempt is kept as a copy, not lost with the give-up.
    const diffPatch = join(result.archivePath!, 'diff.patch');
    assert.ok(existsSync(diffPatch), 'archive should keep the uncommitted repair attempt as diff.patch');
    const patch = readFileSync(diffPatch, 'utf-8');
    assert.ok(patch.includes('unverified fix'), 'the archived patch should contain the repair content');

    // 18:49:09–18:54:14 EST: before the fix, every base merge failed with
    // dirty-worktree on an unchanged tree. After settle the tree is clean.
    assert.equal(
      git(repo.worktreeDir, ['status', '--porcelain', '--untracked-files=no']),
      '',
      'the worktree must be clean so the base merge no longer fails with dirty-worktree',
    );
    assert.equal(git(repo.worktreeDir, ['rev-parse', 'HEAD']), repo.publishedHead, 'the worktree is restored to the published head');

    // The next repair agent (or the person alerted) sees what the stage left.
    const contextFile = join(repo.stateDir, '.stale-artifacts-context.json');
    assert.ok(existsSync(contextFile), '.stale-artifacts-context.json should name the archive');
    const context = JSON.parse(readFileSync(contextFile, 'utf-8'));
    assert.equal(context.stage, 'ready');
    assert.equal(context.stageOutcome, 'give-up');
    assert.equal(context.archivePath, result.archivePath);
  });
});

describe('HOK-3590 replay — reviewer refused with an uncommitted fix (fixture-driven)', () => {
  const fixture = loadIncidentFixture(HOK3590_FIXTURE);

  it('records the stage-exit parameters the settle step consumes', () => {
    const metadata = fixture.incident.metadata;
    assert.equal(metadata.stage, 'review');
    assert.equal(metadata.kind, 'review-fix');
    assert.equal(metadata.stageOutcome, 'refusal');
    assert.equal(metadata.uncommittedPath, 'shared/lib/wavemill-monitor.sh');
    assert.equal(fixture.journey, null);
    assert.ok(fixture.journeyNullReason?.includes('stage-exit-settle-incident-replay.test.ts'));
  });

  it('archives the refused reviewer fix with a context record instead of handing it to the next coder', () => {
    const uncommittedPath = String(fixture.incident.metadata.uncommittedPath);
    const committedContent = 'coding_dirty_handoff_relaunch() { :; }\n';
    const repo = makeIncidentRepo(fixture.initialState.task.issue, fixture.initialState.task.slug, {
      [uncommittedPath]: committedContent,
    });

    // 04:49 EST: the reviewer fixes the previous review's blocker in place.
    const reviewerFix = committedContent + '# recovery-ordering correction: check the retry limit before rerouting\n';
    writeFileSync(join(repo.worktreeDir, uncommittedPath), reviewerFix, 'utf-8');

    // 04:55:12 EST: the review is refused on a different blocker; the fix is uncommitted.
    const result = settleStageExit(settleInputFromFixture(fixture, repo));

    assert.equal(result.status, 'archived', `expected archived, got ${result.status}: ${result.detail}`);
    assert.ok(result.archivePath, 'archivePath should be set');

    // Before any tracked change is discarded, a copy is kept.
    const diffPatch = join(result.archivePath!, 'diff.patch');
    assert.ok(existsSync(diffPatch), 'archive should keep the reviewer fix as diff.patch');
    const patch = readFileSync(diffPatch, 'utf-8');
    assert.ok(patch.includes('recovery-ordering correction'), 'the archived patch should contain the reviewer fix');

    // The context record names the stage that made the change, so the
    // dirty-handoff instruction can no longer call it the coder's own leftover.
    const contextFile = join(repo.stateDir, '.stale-artifacts-context.json');
    assert.ok(existsSync(contextFile), '.stale-artifacts-context.json should exist');
    const context = JSON.parse(readFileSync(contextFile, 'utf-8'));
    assert.equal(context.stage, 'review');
    assert.equal(context.stageOutcome, 'refusal');
    assert.equal(context.archivePath, result.archivePath);

    // The worktree is restored to the published head: no dirty handoff, no
    // `git restore --source=HEAD` run by a coder that believes the change is its own.
    assert.equal(git(repo.worktreeDir, ['status', '--porcelain', '--untracked-files=no']), '');
    assert.equal(
      readFileSync(join(repo.worktreeDir, uncommittedPath), 'utf-8'),
      committedContent,
      'the worktree file is back at the published content while the fix lives in the archive',
    );
  });
});
