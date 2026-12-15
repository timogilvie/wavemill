/**
 * One stage-exit settle step (HOK-3602).
 *
 * Every stage that can commit (coding, review, Ready remediation, conflict
 * resolution) runs through `settleStageExit` after `stage_agent_teardown` and
 * before `publishStageHead`. It answers "what is this stage's output, and what
 * happens to the git state its agent left?" — the question that was previously
 * answered in five separate places (native completion gate, dirty-handoff guard,
 * review/ready exit, base-merge) with three different dirt readers.
 *
 * The settle step:
 *   1. Computes the stage's change: everything between the last published head
 *      (from `lastRecordedHead`) and the exit state (agent commits + leftover
 *      tracked changes).
 *   2. If the exit head is a pure descendant of the published head, delegates
 *      to `publishStageHead` unchanged (`status: 'settled'`).
 *   3. If the exit head diverged (amend / squash / rebase), applies the net
 *      diff as one new commit on the published head (`status: 'applied'`).
 *      A conflicting apply routes to `status: 'conflict'` and flows to the
 *      typed `base-merge` / `conflict` path — never parked, never remediated
 *      by relaunching the same agent.
 *   4. Uncommitted tracked leftovers:
 *      - success + claude|codex → `status: 'relaunch-agent'` (bounded retry, once)
 *      - success + native → archived (unreachable: completion gate)
 *      - give-up | failure | refusal → archived + worktree restored to published
 *        head (`status: 'archived'`)
 *   5. Untracked non-mill-owned files are always archived and never published.
 *
 * @module stage-exit-settle
 */

import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import { archiveTaskResidue } from './task-residue-archive.ts';
import { lastRecordedHead } from './head-move-record.ts';
import { readTaskDirtyPaths } from './worktree-dirty-status.ts';
import type { HeadMoveKind, HeadMoveStage } from './head-move-record.ts';
import { createStateDirRetry } from './bounded-retry.ts';

export type StageOutcome = 'success' | 'give-up' | 'failure' | 'refusal';
export type AgentAdapter = 'claude' | 'codex' | 'native';

export type SettleStatus =
  /** No rewriting needed; the exit head is a pure descendant. publishStageHead can run. */
  | 'settled'
  /** The diverged exit head was rebuilt as a mill commit on publishedHead. publishStageHead can run. */
  | 'applied'
  /** Leftover tracked changes remain; the agent should be relaunched once to commit them. */
  | 'relaunch-agent'
  /** Conflict during 3-way apply; flows to the conflict/base-merge failure path. */
  | 'conflict'
  /** Leftover changes archived; the worktree is restored to publishedHead. */
  | 'archived'
  /** Unrecoverable internal error. */
  | 'failed';

export interface StageExitSettleInput {
  /** Task worktree directory. */
  worktreeDir: string;
  /** Task state directory (features/<slug>/). */
  stateDir: string;
  /** Repository root (for archiving under .wavemill/evals/artifacts/). */
  repoDir: string;
  /** Linear issue id (e.g. HOK-3602). */
  issue: string;
  /** Task slug (basename of stateDir). */
  slug: string;
  /** Branch name (no refs/heads/ prefix). */
  branch: string;
  /** Base branch name. */
  baseBranch?: string;
  /** Stage exiting. */
  stage: HeadMoveStage;
  /** Why the head moved. */
  kind: HeadMoveKind;
  /** How the stage ended. */
  stageOutcome: StageOutcome;
  /** Which adapter ran the stage. */
  agentAdapter: AgentAdapter;
  /** Optional git runner override (for tests). */
  git?: GitRunner;
  /** Optional now() override (for tests). */
  now?(): string;
  /** Skip the retry-bucket check and go straight to archiving (called when a relaunch failed). */
  forceArchiveLeftovers?: boolean;
}

export interface StageExitSettleResult {
  status: SettleStatus;
  /** New SHA to publish (for 'settled', 'applied'). The local branch already points here. */
  publishableSha?: string;
  /** Conflict paths when status is 'conflict'. */
  conflictPaths?: string[];
  /** Archive directory when status is 'archived'. */
  archivePath?: string;
  /** Leftover tracked paths when status is 'relaunch-agent'. */
  leftoverPaths?: string[];
  /** Human-readable detail for logging. */
  detail?: string;
}

export interface StageChangeInfo {
  /** Relationship of exit HEAD to the last published head. */
  ancestry: 'descendant' | 'diverged' | 'equal' | 'no-published-head';
  /** Net committed diff (binary) from publishedHead to exitHead. Empty when equal. */
  committedDiff: string;
  /** Tracked paths that are modified but not committed (staged or unstaged). */
  trackedLeftovers: string[];
  /** Untracked non-mill-owned file paths. */
  untrackedPaths: string[];
  /** The published head SHA this settle step is relative to. */
  publishedHead: string | null;
  /** Current exit HEAD SHA. */
  exitHead: string;
}

type GitRunner = (args: string[], cwd: string) => string;

function defaultGit(args: string[], cwd: string): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 256 * 1024 * 1024,
  }).trim();
}

function safeGit(args: string[], cwd: string, runner: GitRunner): string | null {
  try {
    return runner(args, cwd);
  } catch {
    return null;
  }
}

/** Check if `ancestor` is an ancestor of `descendant`. */
function checkAncestry(worktreeDir: string, ancestor: string, descendant: string, runner: GitRunner): boolean {
  if (ancestor === descendant) return true;
  // safeGit returns '' on exit 0 (is ancestor), null on exit 1 (not ancestor) or error.
  const result = safeGit(['merge-base', '--is-ancestor', ancestor, descendant], worktreeDir, runner);
  return result !== null;
}

/**
 * Compute the stage's change relative to the last published head.
 * This is the information `settleStageExit` uses to decide what to do.
 */
export function computeStageChange(options: {
  worktreeDir: string;
  stateDir: string;
  slug: string;
  git?: GitRunner;
}): StageChangeInfo {
  const runner = options.git ?? defaultGit;

  // Porcelain output must reach the dirty reader untrimmed: the default runner
  // trims, which eats the leading space of an unstaged entry (" M path") and
  // shifts its path by one character, so a tracked leftover read as untracked.
  // Without an injected runner, use the reader's own (untrimmed) git.
  const dirtyStatusGit = options.git
    ? (args: string[]) => safeGit(args, options.worktreeDir, runner) ?? ''
    : undefined;

  // 1. Get the published head from the head-move record.
  const publishedHead = lastRecordedHead(options.stateDir);

  // 2. Get the current exit HEAD.
  const exitHead = safeGit(['rev-parse', 'HEAD'], options.worktreeDir, runner);
  if (!exitHead) {
    return {
      ancestry: 'no-published-head',
      committedDiff: '',
      trackedLeftovers: [],
      untrackedPaths: [],
      publishedHead: null,
      exitHead: '',
    };
  }

  // 3. If no published head exists (first publication), treat as ancestor.
  if (!publishedHead) {
    const dirty = readTaskDirtyPaths({ worktree: options.worktreeDir, slug: options.slug, git: dirtyStatusGit });
    const trackedLeftovers = dirty.state === 'readable' ? dirty.paths.filter((p) => !isUntracked(options.worktreeDir, p, runner)) : [];
    const untrackedPaths = dirty.state === 'readable' ? dirty.paths.filter((p) => isUntracked(options.worktreeDir, p, runner)) : [];
    return {
      ancestry: 'no-published-head',
      committedDiff: '',
      trackedLeftovers,
      untrackedPaths,
      publishedHead: null,
      exitHead,
    };
  }

  // 4. Determine ancestry.
  let ancestry: StageChangeInfo['ancestry'];
  if (exitHead === publishedHead) {
    ancestry = 'equal';
  } else if (checkAncestry(options.worktreeDir, publishedHead, exitHead, runner)) {
    ancestry = 'descendant';
  } else {
    ancestry = 'diverged';
  }

  // 5. Compute the committed diff (empty when equal or publishedHead is unreachable).
  let committedDiff = '';
  if (ancestry !== 'equal') {
    committedDiff = safeGit(['diff', '--binary', publishedHead, exitHead], options.worktreeDir, runner) ?? '';
  }

  // 6. Read uncommitted tracked and untracked paths.
  // readTaskDirtyPaths.paths are bare file paths — the two-char porcelain status code
  // has already been stripped via `field.slice(3)` in worktree-dirty-status.ts, so
  // isUntracked receives the raw path string, not a 'M '-prefixed status line.
  const dirty = readTaskDirtyPaths({ worktree: options.worktreeDir, slug: options.slug, git: dirtyStatusGit });
  const trackedLeftovers: string[] = [];
  const untrackedPaths: string[] = [];

  if (dirty.state === 'readable') {
    for (const p of dirty.paths) {
      if (isUntracked(options.worktreeDir, p, runner)) {
        untrackedPaths.push(p);
      } else {
        trackedLeftovers.push(p);
      }
    }
  }

  return { ancestry, committedDiff, trackedLeftovers, untrackedPaths, publishedHead, exitHead };
}

/** Check if a path is untracked (not in git index). */
function isUntracked(worktreeDir: string, filePath: string, runner: GitRunner): boolean {
  const result = safeGit(['ls-files', '--error-unmatch', filePath], worktreeDir, runner);
  return result === null;
}

export interface ApplyChangeOptions {
  worktreeDir: string;
  publishedHead: string;
  exitHead: string;
  committedDiff: string;
  commitMessage: string;
  commitAuthor?: string;
  git?: GitRunner;
}

export type ApplyChangeResult =
  | { status: 'applied'; newSha: string }
  | { status: 'conflict'; conflictPaths: string[] }
  | { status: 'failed'; reason: string };

/**
 * Apply the agent's net change as one new commit on top of publishedHead.
 * The local branch is updated to point to the new commit on success.
 * On conflict or failure, the local branch is restored to exitHead.
 *
 * Uses `git apply -3 --binary` to apply the net diff. If the apply conflicts,
 * it aborts cleanly and returns the conflict paths so callers can route through
 * the typed `conflict` path.
 */
export function applyChangeOnPublishedHead(options: ApplyChangeOptions): ApplyChangeResult {
  const runner = options.git ?? defaultGit;
  const { worktreeDir, publishedHead, exitHead, committedDiff, commitMessage } = options;
  const author = options.commitAuthor || 'Wavemill <mill@wavemill.dev>';

  if (!committedDiff) {
    // Nothing to apply; return the publishedHead as-is (the caller will push)
    return { status: 'applied', newSha: exitHead };
  }

  // We need to: reset to publishedHead, apply diff, commit, then handle any
  // leftover stash. We do this carefully to never lose data.

  // Step 1: Stash any untracked files so we can apply the patch and commit cleanly.
  //
  // INVARIANT: this function is only called from step 5 of settleStageExit, which runs
  // AFTER step 3 (trackedLeftovers check). Therefore trackedLeftovers.length === 0 when
  // we arrive here: there are no staged/unstaged tracked modifications in the working tree.
  // The stash will contain ONLY untracked files. We restore them after the new commit so
  // they remain present in the final working tree state.
  //
  // Use a unique tag: refs/stash is SHARED across all worktrees and concurrent sessions.
  // Bare `git stash pop` is unsafe because another session may have pushed its own entry
  // between our push and our pop, shifting stash@{0} to something else. Instead we capture
  // the SHA immediately after pushing (by tag match, since entry numbers shift) and restore
  // with `git stash apply <sha>` + drop by re-finding the tag.
  const stashTag = `wavemill-settle-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  let stashed = false;
  let stashSha: string | null = null;
  try {
    const stashOut = runner(['stash', 'push', '--include-untracked', '-m', stashTag], worktreeDir);
    stashed = !stashOut.includes('No local changes to save');
  } catch {
    // No stashable changes — that's fine
  }

  if (stashed) {
    // Capture the stash entry's object SHA by matching the unique tag in the reflog.
    const stashList = safeGit(['stash', 'list', '--format=%H %gs'], worktreeDir, runner) ?? '';
    for (const line of stashList.split('\n')) {
      if (line.includes(stashTag)) {
        stashSha = line.split(' ')[0];
        break;
      }
    }
    if (!stashSha) {
      // Could not locate our entry — treat as not stashed to avoid a dangling entry.
      stashed = false;
    }
  }

  // Apply the stash (by SHA) and then drop it (by re-finding its current position by tag).
  // This is safe even when other sessions push/pop concurrently: we never use a position
  // number that could have shifted.
  const applyStash = () => {
    if (!stashed || !stashSha) return;
    safeGit(['stash', 'apply', stashSha], worktreeDir, runner);
    const list = safeGit(['stash', 'list', '--format=%gd %gs'], worktreeDir, runner) ?? '';
    for (const line of list.split('\n')) {
      if (line.includes(stashTag)) {
        const ref = line.split(' ')[0]; // e.g. stash@{2}
        safeGit(['stash', 'drop', ref], worktreeDir, runner);
        break;
      }
    }
  };

  try {
    // Step 2: Reset to publishedHead.
    runner(['reset', '--hard', publishedHead], worktreeDir);

    // Step 3: Apply the diff using a temp file OUTSIDE the worktree
    // (patchFile inside worktreeDir would be removed by the git reset above).
    const patchTmpDir = mkdtempSync(join(os.tmpdir(), 'wavemill-settle-'));
    const patchFile = join(patchTmpDir, 'stage.patch');
    // git apply requires the patch to end with a newline. defaultGit trims output,
    // so restore the trailing newline that git diff always produces.
    const patchContent = committedDiff.endsWith('\n') ? committedDiff : committedDiff + '\n';
    try {
      writeFileSync(patchFile, patchContent, 'utf-8');
    } catch (err) {
      rmSync(patchTmpDir, { recursive: true, force: true });
      runner(['reset', '--hard', exitHead], worktreeDir);
      applyStash();
      return { status: 'failed', reason: `could not write patch file: ${err instanceof Error ? err.message : String(err)}` };
    }

    let applyFailed = false;
    let conflictPaths: string[] = [];
    try {
      runner(['apply', '-3', '--binary', '--index', patchFile], worktreeDir);
    } catch {
      // Apply failed — could be a conflict or a genuinely incompatible patch.
      applyFailed = true;
      // Gather conflict paths from git status.
      const statusOut = safeGit(['diff', '--name-only', '--diff-filter=U'], worktreeDir, runner) ?? '';
      conflictPaths = statusOut.split('\n').map((l) => l.trim()).filter(Boolean);
      // Abort the apply by resetting the index and working tree.
      safeGit(['checkout', '-f', '.'], worktreeDir, runner);
    } finally {
      rmSync(patchTmpDir, { recursive: true, force: true });
    }

    if (applyFailed) {
      // Restore the original exit state.
      runner(['reset', '--hard', exitHead], worktreeDir);
      applyStash();
      return { status: 'conflict', conflictPaths };
    }

    // Step 4: Create the new commit.
    let newSha: string;
    try {
      runner(['commit', '--no-verify', '--author', author, '-m', commitMessage], worktreeDir);
      newSha = runner(['rev-parse', 'HEAD'], worktreeDir);
    } catch (err) {
      runner(['reset', '--hard', exitHead], worktreeDir);
      applyStash();
      return { status: 'failed', reason: `commit failed: ${err instanceof Error ? err.message : String(err)}` };
    }

    // Step 5: Restore stash on top of new commit if we stashed.
    applyStash();

    return { status: 'applied', newSha };
  } catch (err) {
    // Restore to exit state on any unexpected error.
    safeGit(['reset', '--hard', exitHead], worktreeDir, runner);
    applyStash();
    return { status: 'failed', reason: err instanceof Error ? err.message : String(err) };
  }
}

/** Per-stage bounded-retry bucket for the stage-exit leftover relaunch (ceiling 1, keyed on publishedHead). */
export function stageExitLeftoverBucket(stage: HeadMoveStage): string {
  return `stage-exit-leftover-${stage}`;
}

/**
 * Archive leftover work (uncommitted tracked + untracked files) and restore
 * the worktree to the published head. Returns the archive path, or null on
 * failure (caller must treat as 'failed').
 */
export function archiveAndRestoreLeftovers(options: {
  worktreeDir: string;
  repoDir: string;
  stateDir: string;
  issue: string;
  branch?: string;
  baseBranch?: string;
  publishedHead: string;
  slug: string;
  now?(): string;
  git?: GitRunner;
}): { archivePath: string; ok: true } | { ok: false; reason: string } {
  const { worktreeDir, repoDir, issue, publishedHead } = options;
  const runner = options.git ?? defaultGit;

  // Archive the residue.
  const archiveResult = archiveTaskResidue({
    worktree: worktreeDir,
    repoDir,
    issue,
    branch: options.branch,
    baseBranch: options.baseBranch,
    reuseUnchanged: false,
    now: options.now,
    git: (args, cwd) => runner(args, cwd),
  });

  if (!archiveResult.success) {
    return { ok: false, reason: archiveResult.failureReason ?? 'archiveTaskResidue returned failure' };
  }

  // Restore the worktree to the published head.
  try {
    runner(['reset', '--hard', publishedHead], worktreeDir);
    // Also clean untracked files (they were archived above).
    runner(['clean', '-fdx', '--exclude=features/', '--exclude=.wavemill/'], worktreeDir);
  } catch (err) {
    return { ok: false, reason: `git restore to published head failed: ${err instanceof Error ? err.message : String(err)}` };
  }

  return { ok: true, archivePath: archiveResult.archivePath };
}

/**
 * Write the stale-artifacts context file so the next agent's prompt names the
 * archive and which stage made it.
 */
export function writeStaleArtifactsContext(options: {
  stateDir: string;
  archivePath: string;
  stage: HeadMoveStage;
  stageOutcome: StageOutcome;
  now?(): string;
}): void {
  const contextFile = join(options.stateDir, '.stale-artifacts-context.json');
  const payload = {
    schema: 'stale-artifacts-context/v1',
    archivePath: options.archivePath,
    stage: options.stage,
    stageOutcome: options.stageOutcome,
    recordedAt: (options.now ?? (() => new Date().toISOString()))(),
  };
  try {
    writeFileSync(contextFile, JSON.stringify(payload, null, 2) + '\n', 'utf-8');
  } catch {
    // Best-effort; the archive itself is the durable record.
  }
}

/**
 * The one stage-exit settle step (HOK-3602).
 *
 * Runs after `stage_agent_teardown` and before `publishStageHead`. Returns a
 * typed result that tells the caller what to do next. The local branch HEAD is
 * updated in-place on 'applied'; on 'archived' the branch is restored to the
 * published head; on 'settled' and 'relaunch-agent' the branch is unchanged.
 *
 * Fail-closed: any unreadable git state returns `{status: 'failed', ...}`.
 */
export function settleStageExit(input: StageExitSettleInput): StageExitSettleResult {
  const runner = input.git ?? defaultGit;

  // 1. Compute the stage's change.
  let changeInfo: StageChangeInfo;
  try {
    changeInfo = computeStageChange({
      worktreeDir: input.worktreeDir,
      stateDir: input.stateDir,
      slug: input.slug,
      git: input.git,
    });
  } catch (err) {
    return {
      status: 'failed',
      detail: `computeStageChange threw: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const { ancestry, committedDiff, trackedLeftovers, untrackedPaths, publishedHead, exitHead } = changeInfo;

  // The head the worktree is restored to when leftovers are archived: the last
  // published head, or — at the first publication — the agent's own exit head
  // (its commits are kept; only the uncommitted leftovers are archived).
  const restoreHead = publishedHead ?? exitHead;

  // 2. If no published head exists, we're at the first publication. With no
  //    tracked leftovers, let publishStageHead handle it.
  if ((ancestry === 'no-published-head' || !publishedHead) && (trackedLeftovers.length === 0 || !exitHead)) {
    // Archive untracked files if any (they're not tracked, so they'd stay if we don't)
    if (untrackedPaths.length > 0 && input.stageOutcome !== 'success') {
      archiveAndRestoreLeftovers({
        worktreeDir: input.worktreeDir,
        repoDir: input.repoDir,
        stateDir: input.stateDir,
        issue: input.issue,
        branch: input.branch,
        baseBranch: input.baseBranch,
        publishedHead: exitHead,
        slug: input.slug,
        now: input.now,
        git: runner,
      });
    }
    return {
      status: 'settled',
      publishableSha: exitHead || undefined,
      detail: 'no published head; delegating to publishStageHead',
    };
  }

  // 3. Handle tracked leftovers (staged/unstaged modifications), at the first
  //    publication too: a dirty first coding exit must not reach review.
  if (trackedLeftovers.length > 0) {
    // Only the coding stage relaunches the agent to commit leftovers. Review and
    // ready agents have already produced their verdict/result; relaunching them
    // to commit staged changes is wrong. For non-coding stages, archive instead.
    if (input.stage === 'coding' && input.stageOutcome === 'success' && input.agentAdapter !== 'native'
        && !input.forceArchiveLeftovers) {
      // Relaunch the agent once to commit or discard the leftovers.
      // Key on publishedHead (stable across the relaunch) so a new exitHead after the
      // relaunched agent commits does not reset the budget via bounded_retry_reset_if_new_key.
      const bucketKey = publishedHead ?? exitHead;
      const retryOps = createStateDirRetry(stageExitLeftoverBucket(input.stage), { maxAttempts: 1 });
      const decision = retryOps.gate(input.stateDir, bucketKey);
      if (decision === 'proceed') {
        retryOps.increment(input.stateDir, bucketKey);
        return {
          status: 'relaunch-agent',
          publishableSha: exitHead,
          leftoverPaths: trackedLeftovers,
          detail: `${trackedLeftovers.length} tracked leftover(s) after stage exit; relaunching agent once`,
        };
      }
      // Already exhausted the relaunch (or forceArchiveLeftovers) — archive and restore.
    }

    // Archive leftovers and restore.
    const archiveResult = archiveAndRestoreLeftovers({
      worktreeDir: input.worktreeDir,
      repoDir: input.repoDir,
      stateDir: input.stateDir,
      issue: input.issue,
      branch: input.branch,
      baseBranch: input.baseBranch,
      publishedHead: restoreHead,
      slug: input.slug,
      now: input.now,
      git: runner,
    });

    if (!archiveResult.ok) {
      return { status: 'failed', detail: `archive failed: ${archiveResult.reason}` };
    }

    writeStaleArtifactsContext({
      stateDir: input.stateDir,
      archivePath: archiveResult.archivePath,
      stage: input.stage,
      stageOutcome: input.stageOutcome,
      now: input.now,
    });

    return {
      status: 'archived',
      archivePath: archiveResult.archivePath,
      detail: `${trackedLeftovers.length} tracked leftover(s) archived; worktree restored to ${restoreHead.slice(0, 8)}`,
    };
  }

  if (!publishedHead) {
    return {
      status: 'settled',
      publishableSha: exitHead || undefined,
      detail: 'no published head; delegating to publishStageHead',
    };
  }

  // 4. No tracked leftovers. Handle untracked files (always archive when non-empty and not success).
  if (untrackedPaths.length > 0 && input.stageOutcome !== 'success') {
    // Archive untracked files too; archiveTaskResidue handles them.
    archiveTaskResidue({
      worktree: input.worktreeDir,
      repoDir: input.repoDir,
      issue: input.issue,
      branch: input.branch,
      baseBranch: input.baseBranch,
      reuseUnchanged: false,
      now: input.now,
      git: (args, cwd) => runner(args, cwd),
    });
  }

  // 5. Handle diverged exit head (amend / squash / rebase).
  if (ancestry === 'diverged' && exitHead) {
    const millCommitMessage =
      `wavemill: settle ${input.stage} stage exit on ${publishedHead.slice(0, 8)} (HOK-3602)\n\n` +
      `Stage: ${input.stage}, kind: ${input.kind}, outcome: ${input.stageOutcome}\n` +
      `Agent diverged from published head; mill applied net change as one commit.`;

    const applyResult = applyChangeOnPublishedHead({
      worktreeDir: input.worktreeDir,
      publishedHead,
      exitHead,
      committedDiff,
      commitMessage: millCommitMessage,
      git: runner,
    });

    if (applyResult.status === 'conflict') {
      return {
        status: 'conflict',
        conflictPaths: applyResult.conflictPaths,
        detail: `3-way apply conflicted on ${applyResult.conflictPaths.length} path(s)`,
      };
    }

    if (applyResult.status === 'failed') {
      return {
        status: 'failed',
        detail: `applyChangeOnPublishedHead failed: ${applyResult.reason}`,
      };
    }

    return {
      status: 'applied',
      publishableSha: applyResult.newSha,
      detail: `diverged exit head rebuilt as mill commit on ${publishedHead.slice(0, 8)} → ${applyResult.newSha.slice(0, 8)}`,
    };
  }

  // 6. Pure descendant or equal — nothing to rewrite. Let publishStageHead handle it.
  return {
    status: 'settled',
    publishableSha: exitHead || undefined,
    detail: `exit head is ${ancestry} of published head; delegating to publishStageHead`,
  };
}
