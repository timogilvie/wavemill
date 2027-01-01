import { isChallengerTaskId, TASK_ID_RE } from './task-identity.ts';
import { findHistoricalTask, findSiblingPr, resolveSiblingIdentity } from './challenge-sibling.ts';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { archiveTaskResidue, taskResidueFingerprint, type ArchiveTaskResidueResult } from './task-residue-archive.ts';
import { filterWorktreeDirtyStatus } from './worktree-dirty-status.ts';
import { computeChangeIdentity } from './change-identity.ts';
import { settledOutcome } from './task-settlement.ts';
import { taskWorktreePathStatus } from './task-worktree-resolver.ts';
import { isMillOwnedEvidencePath, millOwnedEntry, partitionTerminalDirtyStatus } from './mill-owned-paths.ts';
import { archiveTaskEvidence, evidenceReleaseList } from './task-evidence-archive.ts';
import { resolveTaskArtifact } from './task-artifact-lookup.ts';
import {
  appendTombstoneToArchive,
  compactHotRecord,
  enforceHotStateByteCap,
  DEFAULT_BYTE_CAP,
} from './state-archive.ts';
import {
  mutateWorkflowState,
  readWorkflowState as readCanonicalWorkflowState,
  type WorkflowState,
} from './workflow-state.ts';

export type { WorkflowState };

function readJsonFile(path: string): JsonRecord | undefined {
  if (!existsSync(path)) return undefined;
  try {
    return JSON.parse(readFileSync(path, 'utf-8')) as JsonRecord;
  } catch {
    return undefined;
  }
}

function stageResultArtifactName(stage: 'coding' | 'review'): string {
  return `.${stage}-result.json`;
}

function hasPendingRemediationEvidence(worktree: string, slug: string, issueId: string, repoDir: string): boolean {
  if (!worktree || !slug) return false;
  const codingArtifact = resolveTaskArtifact({ issueId, slug, artifactName: stageResultArtifactName('coding'), worktreeDir: worktree, repoDir });
  const codingResult = codingArtifact ? readJsonFile(codingArtifact.path) : undefined;
  const reviewArtifact = resolveTaskArtifact({ issueId, slug, artifactName: stageResultArtifactName('review'), worktreeDir: worktree, repoDir });
  const reviewResult = reviewArtifact ? readJsonFile(reviewArtifact.path) : undefined;
  const codingCompleted = taskString(codingResult, 'status') === 'completed';
  if (!reviewResult) return codingCompleted;
  const artifacts = reviewResult.artifacts;
  const review = artifacts && typeof artifacts === 'object' && !Array.isArray(artifacts)
    ? ((artifacts as JsonRecord).type === 'review' ? artifacts as JsonRecord : ((artifacts as JsonRecord).review as JsonRecord | undefined) ?? {})
    : {};
  const reviewRefused = taskString(reviewResult, 'status') === 'failed' || taskString(review, 'verdict') === 'not_ready';
  if (!codingCompleted) return reviewRefused;

  const codingFinished = Date.parse(taskString(codingResult, 'finishedAt'));
  const reviewFinished = Date.parse(taskString(reviewResult, 'finishedAt'));
  if (Number.isFinite(codingFinished) && Number.isFinite(reviewFinished)) {
    return codingFinished >= reviewFinished || reviewRefused;
  }
  // Older artifacts may omit timestamps; the latest review result takes precedence.
  return reviewRefused;
}

/**
 * Wavemill's own shell libraries. These ship with the wavemill install, so
 * resolve them next to this module, never under the milled repo's dir.
 */
export const WAVEMILL_COMMON_SCRIPT = fileURLToPath(new URL('./wavemill-common.sh', import.meta.url));
export const TERMINAL_RECONCILER_SCRIPT = fileURLToPath(new URL('./terminal-reconciler.sh', import.meta.url));

export type JsonRecord = Record<string, unknown>;

export interface TerminalTaskTombstone {
  schemaVersion: 1;
  issue: string;
  slug: string;
  branch: string;
  worktree: string;
  prNumber: string;
  workflowOutcome: string;
  resourceDisposition: string;
  challengePairId: string;
  challengeRole: string;
  runEpoch: string;
  attempt: string;
  /** HOK-3373: the settled run's identity; survives hot-state compaction. */
  runId?: string;
  /** HOK-3373: the Linear state that landed for this run (no re-sync after reap). */
  linearSyncedState?: string;
  actor: string;
  command: string;
  createdAt: string;
  decisionStatus: string;
  decisionReason: string;
  task: JsonRecord;
  pr?: PrEvidence;
}

export interface PrEvidence {
  number: string;
  state: 'OPEN' | 'CLOSED' | 'MERGED' | 'UNKNOWN';
  mergedAt: string;
  headRefOid: string;
  headRefName: string;
  baseRefName: string;
  mergeCommitOid: string;
}

export interface GitEvidence {
  worktreeExists: boolean;
  worktreeDirty: boolean | 'unknown';
  dirtyStatus: string;
  localBranchExists: boolean;
  resourceStatusReadable?: boolean;
  localHeadSha: string;
  remoteHeadSha: string;
  remoteContainsHead: boolean;
  commitsAhead: number | null;
  published: boolean | 'unknown';
  worktreeIdentity?: string;
  verifiedTopLevel?: string;
}

export type TerminalInboxStatus =
  | 'would-reap'
  | 'would-abandon-loser'
  | 'would-abandon-aborted'
  | 'would-archive-and-reap'
  | 'refused'
  | 'already-reaped'
  | 'not-terminal'
  | 'kept'
  | 'executed';

export interface TerminalInboxDecision {
  issue: string;
  slug: string;
  branch: string;
  worktree: string;
  prNumber: string;
  status: TerminalInboxStatus;
  refusalReason: string;
  workflowOutcome: string;
  resourceDisposition: string;
  challengeRole: string;
  challengePairId: string;
  /**
   * HOK-3209: how the sibling-identity resolver sourced the pair metadata.
   * `task-metadata` — both `challengeRole` and `challengePairId` were present on the row.
   * `inferred-from-task-id` — the row's pair fields were null; identity was derived
   *   from the task ID itself (via the task-identity helpers) and a sibling PR was found.
   * `none` — either the task ID did not parse, or inference ran but no sibling PR
   *   turned up anywhere, so the row is treated as unpaired.
   */
  pairEvidence: 'task-metadata' | 'inferred-from-task-id' | 'none';
  siblingPrNumber: string;
  siblingPrState: string;
  siblingTaskPresent: boolean;
  pr: PrEvidence;
  git: GitEvidence;
  pane: {
    windowId: string;
    paneState: string;
    paneReleased: boolean;
    intendedAction: 'release' | 'none';
  };
  intendedActions: string[];
  /** The command that executes this exact decision; empty when it is refused. */
  recommendedCommand?: string;
  /** HOK-3201: operator-set hold (`keep` short-circuits auto-reap). Empty when no hold is set. */
  cleanupHold?: string;
  /** HOK-3160: when archive-and-reap executes, the resulting archive path. */
  archive?: {
    path: string;
    diffPath: string;
    bundlePath?: string;
    untrackedCount: number;
    residueFingerprint?: string;
  };
  /** Fingerprint verified around task-evidence archival before release. */
  evidenceArchiveFingerprint?: string;
}

export interface ClassifyRequest {
  worktreeDir?: string;
  taskBranch: string;
  baseBranch: string;
  issue?: string;
  pr?: string;
}

export interface ClassifyEvidence {
  worktreeIdentity: string;
  verifiedTopLevel: string;
  orphanIndependentPaths?: string;
  localHeadSha?: string;
  remoteHeadSha?: string;
  prHeadOid?: string;
  prState?: string;
  dirtyStatus?: string;
  [evidence: string]: unknown;
}

export interface CleanupDeps {
  git(args: string[], cwd: string): string;
  gh(args: string[], cwd: string): string;
  /** Test seam for synthetic worktree fixtures; production uses the resolver. */
  taskWorktreeStatus?(repoDir: string, worktree: string): 'registered' | 'unknown';
  classify?(request: ClassifyRequest, repoDir: string): ClassifyEvidence;
  cleanup(decision: TerminalInboxDecision, context: CleanupExecuteContext): void;
  now(): string;
}

export interface CleanupExecuteContext {
  repoDir: string;
  stateFile: string;
  baseBranch: string;
  session: string;
  abandon: boolean;
  /** HOK-3160: cleanup entered via `--archive-and-reap`; the worktree residue has already been archived. */
  archiveAndReap?: boolean;
  /** Directory holding wavemill-common.sh / terminal-reconciler.sh. Defaults to the wavemill install; tests inject stubs. */
  wavemillLibDir?: string;
}

export interface CleanupOptions {
  repoDir: string;
  stateFile?: string;
  issue?: string;
  inbox?: boolean;
  execute?: boolean;
  abandon?: boolean;
  /** HOK-3160: archive the worktree's residue to `.wavemill/evals/artifacts/<ID>/retired-arm-residue/` before reaping. Requires a delivered task (merged PR, or retired arm with a merged/closed sibling, or a PR-less aborted arm). */
  archiveAndReap?: boolean;
  json?: boolean;
  out?: string;
  baseBranch?: string;
  deps?: CleanupDeps;
}

const terminalStatuses = new Set(['merged', 'complete', 'completed', 'completed-external', 'closed', 'done', 'aborted', 'error', 'superseded']);
const issuePattern = TASK_ID_RE;

function archiveAndVerifyTaskEvidence(decision: TerminalInboxDecision, context: CleanupExecuteContext, discardVerifiedTrackedEvidence = false): string | undefined {
  if (!decision.worktree || !existsSync(decision.worktree)) return undefined;
  const fingerprintInput = {
    issue: decision.issue,
    worktree: decision.worktree,
    repoDir: context.repoDir,
    branch: decision.branch,
    baseBranch: context.baseBranch,
    prNumber: decision.prNumber,
    prHeadRef: decision.pr.headRefOid || decision.pr.mergeCommitOid,
  };
  const manifest = archiveTaskEvidence({ issueId: decision.issue, slug: decision.slug, repoDir: context.repoDir, worktreeDir: decision.worktree });
  const released = new Set(evidenceReleaseList(manifest).trim().split(/\r?\n/).filter(Boolean));
  const status = execFileSync('git', ['-C', decision.worktree, 'status', '--porcelain', '--untracked-files=all'], { encoding: 'utf-8', maxBuffer: CLEANUP_CHILD_MAX_BUFFER });
  const trackedEvidencePaths: string[] = [];
  for (const line of status.split(/\r?\n/).filter(Boolean)) {
    const match = /^([ MADRCU?!]{2}) (.+)$/.exec(line);
    if (!match) continue;
    const path = match[2].includes(' -> ') ? match[2].slice(match[2].lastIndexOf(' -> ') + 4) : match[2];
    if (!isMillOwnedEvidencePath(path)) continue;
    const prefix = `features/${decision.slug}/`;
    const name = path.startsWith(prefix) ? path.slice(prefix.length) : '';
    if (!name) throw new Error(`tracked evidence was not verified by its archive: ${path}`);
    if (match[1].includes('?') || match[1].includes('!')) continue;
    trackedEvidencePaths.push(path);
    let digest: string;
    try {
      digest = createHash('sha256').update(readFileSync(join(decision.worktree, path))).digest('hex');
    } catch (error) {
      if (match[1].includes('D') && (error as NodeJS.ErrnoException).code === 'ENOENT') {
        const indexBytes = execFileSync('git', ['-C', decision.worktree, 'show', `:${path}`], { maxBuffer: CLEANUP_CHILD_MAX_BUFFER });
        const indexDigest = createHash('sha256').update(indexBytes).digest('hex');
        if (!released.has(`${indexDigest} ${name}`)) throw new Error(`deleted tracked evidence was not verified by its archive: ${path}`);
        continue;
      }
      throw error;
    }
    if (!released.has(`${digest} ${name}`)) throw new Error(`tracked evidence was not verified by its archive: ${path}`);
    if (match[1][0] !== ' ') {
      const indexBytes = execFileSync('git', ['-C', decision.worktree, 'show', `:${path}`], { maxBuffer: CLEANUP_CHILD_MAX_BUFFER });
      const indexDigest = createHash('sha256').update(indexBytes).digest('hex');
      if (!released.has(`${indexDigest} ${name}`)) throw new Error(`staged tracked evidence was not verified by its archive: ${path}`);
    }
  }
  const fingerprintBeforeDiscard = taskResidueFingerprint(fingerprintInput);
  if (!fingerprintBeforeDiscard) throw new Error('worktree residue fingerprint is unreadable; retained without cleanup');
  if (context.archiveAndReap && (!decision.archive?.residueFingerprint || fingerprintBeforeDiscard !== decision.archive.residueFingerprint)) {
    throw new Error('worktree residue changed after its archive snapshot; retained without reset');
  }
  if (discardVerifiedTrackedEvidence && trackedEvidencePaths.length) {
    execFileSync('git', ['-C', decision.worktree, 'restore', '--source=HEAD', '--staged', '--worktree', '--', ...trackedEvidencePaths]);
  }
  const fingerprintAfter = taskResidueFingerprint(fingerprintInput);
  if (!fingerprintAfter) throw new Error('worktree residue fingerprint is unreadable after evidence cleanup; retained without cleanup');
  return fingerprintAfter;
}

// Node's default child-process output cap is 1 MiB. A worktree's ignored-file
// listing passes that once node_modules is installed, and a capped read throws,
// which cleanup reads as "worktree status unreadable" and refuses every reap
// (HOK-3744). Reads in this module get a cap far above any real listing.
export const CLEANUP_CHILD_MAX_BUFFER = 256 * 1024 * 1024;

export const defaultCleanupDeps: CleanupDeps = {
  git(args, cwd) {
    return execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: CLEANUP_CHILD_MAX_BUFFER });
  },
  gh(args, cwd) {
    return execFileSync('gh', args, { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: CLEANUP_CHILD_MAX_BUFFER });
  },
  classify(request, repoDir) {
    try {
      const script = 'set -euo pipefail\nsource "$WAVEMILL_COMMON_SCRIPT"\nwavemill_classify_task_cleanup "$WAVEMILL_CLASSIFY_WORKTREE" "$WAVEMILL_CLASSIFY_BRANCH" "$WAVEMILL_CLASSIFY_BASE" classify "$WAVEMILL_CLASSIFY_ISSUE" "$WAVEMILL_CLASSIFY_PR"';
      const env = {
        ...process.env,
        REPO_DIR: repoDir,
        STATE_FILE: statePath(repoDir),
        BASE_BRANCH: request.baseBranch,
        WORKTREE_ROOT: request.worktreeDir ? dirname(request.worktreeDir) : dirname(repoDir),
        WAVEMILL_COMMON_SCRIPT,
        WAVEMILL_CLASSIFY_WORKTREE: request.worktreeDir || '',
        WAVEMILL_CLASSIFY_BRANCH: request.taskBranch,
        WAVEMILL_CLASSIFY_BASE: request.baseBranch,
        WAVEMILL_CLASSIFY_ISSUE: request.issue || '',
        WAVEMILL_CLASSIFY_PR: request.pr || '',
      };
      const output = execFileSync('bash', ['-lc', script], { cwd: repoDir, env, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: CLEANUP_CHILD_MAX_BUFFER });
      const evidence = JSON.parse(output.trim()) as ClassifyEvidence;
      return evidence;
    } catch (error) {
      return {
        worktreeIdentity: '',
        verifiedTopLevel: '',
      };
    }
  },
  cleanup(decision, context) {
    // HOK-3160: when archive-and-reap executes, reset the worktree so the
    // shell cleanup's dirty-worktree refusal sees a clean tree. The residue
    // was already archived under .wavemill/evals/artifacts/<ID>/ in the
    // previous step; nothing is lost by resetting here. A PR-less arm also
    // needs abandon authority to delete the unpushed head.
    if (decision.status === 'would-reap' && decision.worktree && existsSync(decision.worktree)) {
      try {
        const fingerprintInput = {
          issue: decision.issue,
          worktree: decision.worktree,
          repoDir: context.repoDir,
          branch: decision.branch,
          baseBranch: context.baseBranch,
          prNumber: decision.prNumber,
          prHeadRef: decision.pr.headRefOid || decision.pr.mergeCommitOid,
        };
        const currentFingerprint = taskResidueFingerprint(fingerprintInput);
        if (!decision.evidenceArchiveFingerprint || currentFingerprint !== decision.evidenceArchiveFingerprint) {
          throw new Error('worktree residue changed after its evidence archive; retained without cleanup');
        }
      } catch (error) {
        throw new Error(`terminal cleanup could not archive owned evidence before reset: ${(error as Error).message}`);
      }
    }
    if (context.archiveAndReap && decision.worktree && existsSync(decision.worktree)) {
      const fingerprintInput = {
        issue: decision.issue,
        worktree: decision.worktree,
        repoDir: context.repoDir,
        branch: decision.branch,
        baseBranch: context.baseBranch,
        prNumber: decision.prNumber,
        prHeadRef: decision.pr.headRefOid || decision.pr.mergeCommitOid,
      };
      const currentFingerprint = taskResidueFingerprint(fingerprintInput);
      if (!decision.archive?.residueFingerprint || currentFingerprint !== decision.archive.residueFingerprint) {
        throw new Error('worktree residue changed after its archive snapshot; retained without reset');
      }
      execFileSync('git', ['-C', decision.worktree, 'reset', '--hard', 'HEAD'], { stdio: 'ignore' });
      execFileSync('git', ['-C', decision.worktree, 'clean', '-fdx'], { stdio: 'ignore' });
    }
    const script = [
      'set -euo pipefail',
      'log() { if [[ "$#" -gt 0 && "$1" == "debug" ]]; then shift; fi; printf "%s\\n" "$*" >&2; }',
      'log_warn() { printf "WARN: %s\\n" "$*" >&2; }',
      `source "${(context.wavemillLibDir ? join(context.wavemillLibDir, 'wavemill-common.sh') : WAVEMILL_COMMON_SCRIPT).replace(/"/g, '\\"')}"`,
      `source "${(context.wavemillLibDir ? join(context.wavemillLibDir, 'terminal-reconciler.sh') : TERMINAL_RECONCILER_SCRIPT).replace(/"/g, '\\"')}"`,
      `cleanup_completed_task "${decision.issue.replace(/"/g, '\\"')}" "${decision.slug.replace(/"/g, '\\"')}" "operator terminal inbox cleanup"`,
    ].join('\n');
    const abandon = context.abandon || (context.archiveAndReap === true && !decision.prNumber);
    const env = {
      ...process.env,
      REPO_DIR: context.repoDir,
      STATE_FILE: context.stateFile,
      SESSION: context.session,
      BASE_BRANCH: context.baseBranch,
      WORKTREE_ROOT: dirname(decision.worktree || context.repoDir),
      WAVEMILL_CLEANUP_ABANDON_ISSUE: abandon ? decision.issue : '',
      CLEANUP_DECISION_ACTION: decision.status === 'would-archive-and-reap' ? 'archive-and-reap' : 'reap',
    };
    execFileSync('bash', ['-lc', script], { cwd: context.repoDir, env, stdio: 'inherit' });
  },
  now() {
    return new Date().toISOString();
  },
};

export function statePath(repoDir: string, explicit?: string): string {
  return explicit ? (isAbsolute(explicit) ? explicit : resolve(repoDir, explicit)) : join(repoDir, '.wavemill', 'workflow-state.json');
}

/**
 * A missing state file is an empty inbox; an unreadable one fails closed so a
 * corrupt file never reads as "nothing to protect".
 */
function readCleanupState(path: string): WorkflowState {
  if (!existsSync(path)) return { tasks: {} };
  const state = readCanonicalWorkflowState(path);
  if (!state) throw new Error(`workflow state at ${path} is not a readable JSON object`);
  return state;
}

function taskString(task: JsonRecord | undefined, key: string): string {
  const value = task?.[key];
  if (typeof value === 'number') return String(value);
  return typeof value === 'string' ? value : '';
}

function taskBoolean(task: JsonRecord | undefined, key: string): boolean {
  return task?.[key] === true;
}

function lifecycle(task: JsonRecord | undefined): JsonRecord {
  const value = task?.lifecycle;
  return value && typeof value === 'object' && !Array.isArray(value) ? value as JsonRecord : {};
}

/**
 * HOK-3201: operator-set hold on a terminal task. When
 * `lifecycle.retention.hold === 'keep'` the inbox never auto-reaps the task,
 * independent of whether its residue is unpublished. Returns `''` when no
 * hold is set.
 */
function retentionHold(task: JsonRecord | undefined): string {
  const retention = lifecycle(task).retention;
  if (!retention || typeof retention !== 'object' || Array.isArray(retention)) return '';
  const hold = (retention as JsonRecord).hold;
  return typeof hold === 'string' ? hold : '';
}

function launchContract(task: JsonRecord | undefined): JsonRecord {
  const value = lifecycle(task).launchContract;
  return value && typeof value === 'object' && !Array.isArray(value) ? value as JsonRecord : {};
}

function deliveryEvidence(task: JsonRecord | undefined): JsonRecord {
  const value = lifecycle(task).deliveryEvidence;
  return value && typeof value === 'object' && !Array.isArray(value) ? value as JsonRecord : {};
}

function workflowOutcome(task: JsonRecord | undefined): string {
  const explicit = taskString(lifecycle(task), 'workflowOutcome');
  if (explicit) return explicit;
  const status = taskString(task, 'status');
  const phase = taskString(task, 'phase');
  if (status === 'merged' || phase === 'done') return 'merged';
  if (['closed', 'complete', 'completed', 'completed-external', 'done', 'superseded'].includes(status) || ['closed', 'superseded'].includes(phase)) return 'closed';
  if (status === 'aborted' || phase === 'aborted') return 'aborted';
  if (status === 'error' || phase === 'error') return 'error';
  return 'active';
}

function resourceDisposition(task: JsonRecord | undefined): string {
  return taskString(lifecycle(task), 'resourceDisposition') || (workflowOutcome(task) === 'active' ? 'allocated' : 'verification-required');
}

function isTerminalTask(task: JsonRecord | undefined): boolean {
  if (!task) return false;
  const status = taskString(task, 'status');
  const phase = taskString(task, 'phase');
  return workflowOutcome(task) !== 'active' || terminalStatuses.has(status) || terminalStatuses.has(phase);
}

function normalizePrState(state: string, mergedAt: string): PrEvidence['state'] {
  if (mergedAt) return 'MERGED';
  if (state === 'MERGED' || state === 'CLOSED' || state === 'OPEN') return state;
  return 'UNKNOWN';
}

function parsePr(output: string, fallbackPr: string): PrEvidence {
  const parsed = JSON.parse(output) as JsonRecord;
  const mergeCommit = parsed.mergeCommit && typeof parsed.mergeCommit === 'object' ? parsed.mergeCommit as JsonRecord : {};
  const mergedAt = taskString(parsed, 'mergedAt');
  const state = normalizePrState(taskString(parsed, 'state'), mergedAt);
  return {
    number: taskString(parsed, 'number') || fallbackPr,
    state,
    mergedAt,
    headRefOid: taskString(parsed, 'headRefOid'),
    headRefName: taskString(parsed, 'headRefName'),
    baseRefName: taskString(parsed, 'baseRefName'),
    mergeCommitOid: taskString(mergeCommit, 'oid'),
  };
}

function unknownPr(prNumber = ''): PrEvidence {
  return { number: prNumber, state: 'UNKNOWN', mergedAt: '', headRefOid: '', headRefName: '', baseRefName: '', mergeCommitOid: '' };
}

function fetchPr(repoDir: string, prNumber: string, task: JsonRecord | undefined, deps: CleanupDeps): PrEvidence {
  if (!prNumber) return unknownPr();
  try {
    return parsePr(deps.gh(['pr', 'view', prNumber, '--json', 'number,state,mergedAt,headRefOid,headRefName,baseRefName,mergeCommit'], repoDir), prNumber);
  } catch {
    const evidence = deliveryEvidence(task);
    return {
      number: prNumber,
      state: normalizePrState(taskString(evidence, 'prState'), taskString(evidence, 'prMergedAt')),
      mergedAt: taskString(evidence, 'prMergedAt'),
      headRefOid: taskString(evidence, 'prHeadSha') || taskString(evidence, 'prHeadRefOid'),
      headRefName: taskString(evidence, 'prHeadRefName'),
      baseRefName: taskString(evidence, 'prBaseBranch'),
      mergeCommitOid: taskString(evidence, 'mergeSha'),
    };
  }
}

function safeGit(deps: CleanupDeps, args: string[], cwd: string): string | undefined {
  try {
    return deps.git(args, cwd);
  } catch {
    return undefined;
  }
}

function registeredWorktreeGit(
  repoDir: string,
  worktree: string,
  args: string[],
  deps: CleanupDeps,
): string | undefined {
  const resolvedStatus = taskWorktreePathStatus(repoDir, worktree).status;
  const registered = deps.taskWorktreeStatus
    ? deps.taskWorktreeStatus(repoDir, worktree) === 'registered'
    : resolvedStatus === 'registered';
  if (!registered) return undefined;
  // allow-settled-attempt: registered task worktree was checked immediately above
  return safeGit(deps, ['-C', worktree, ...args], repoDir);
}

function collectGitEvidence(repoDir: string, task: JsonRecord | undefined, branch: string, worktree: string, baseBranch: string, deps: CleanupDeps, checkWorktreeStatus = true): GitEvidence {
  const worktreeExists = Boolean(worktree && existsSync(worktree));
  const worktreeRegistered = worktreeExists && (deps.taskWorktreeStatus
    ? deps.taskWorktreeStatus(repoDir, worktree) === 'registered'
    : taskWorktreePathStatus(repoDir, worktree).status === 'registered');
  let dirtyStatus = '';
  let worktreeDirty: boolean | 'unknown' = false;
  if (worktreeExists && checkWorktreeStatus) {
    const status = registeredWorktreeGit(
      repoDir, worktree, ['status', '--porcelain', '--untracked-files=all'], deps,
    );
    if (status === undefined) {
      worktreeDirty = 'unknown';
    } else {
      // Share the shell helper's exact filter (HOK-3088) so cleanup and the
      // observer never disagree on whether the tree still holds real work.
      // Keep the complete porcelain snapshot for terminal cleanup's ownership
      // partition. The filtered view remains the worktree dirt signal used by
      // the completion-gate contract.
      // Preserve porcelain before the completion-gate filter: terminal cleanup
      // must still see owned evidence (including untracked evidence) so it can
      // archive and hash-verify it before discard.
      const ignored = registeredWorktreeGit(
        repoDir, worktree, ['ls-files', '--others', '--ignored', '--exclude-standard', '-z'], deps,
      );
      if (ignored === undefined) {
        worktreeDirty = 'unknown';
      } else {
        const ignoredOwnedOutputs = ignored.split('\0').filter((path) => {
          const owned = millOwnedEntry(path);
          return Boolean(path && path !== '.wavemill/evals/artifacts' && !path.startsWith('.wavemill/evals/artifacts/')
            && owned && owned.disposition !== 'evidence');
        })
          .map((path) => `!! ${path}`);
        const lines = [...status.split(/\r?\n/).filter(Boolean), ...ignoredOwnedOutputs];
        dirtyStatus = lines.length ? `${lines.join('\n')}\n` : '';
      }
      const terminalDirt = partitionTerminalDirtyStatus(dirtyStatus);
      const filtered = filterWorktreeDirtyStatus(status);
      if (worktreeDirty !== 'unknown') worktreeDirty = filtered.length > 0 || terminalDirt.ownedUntrackedEvidence.length > 0
        || terminalDirt.ownedTrackedEvidence.length > 0;
    }
  }

  const localRefs = branch ? safeGit(deps, ['for-each-ref', '--format=%(refname)', `refs/heads/${branch}`], repoDir) : '';
  const resourceStatusReadable = localRefs !== undefined;
  const localBranchExists = Boolean(branch && localRefs?.split(/\r?\n/).includes(`refs/heads/${branch}`));
  // The registered worktree's HEAD is authoritative, including when it is
  // detached while a stale branch ref still exists. Otherwise cleanup could
  // mistake unique detached commits for the already-published branch tip.
  const worktreeHead = worktreeRegistered
    ? registeredWorktreeGit(repoDir, worktree, ['rev-parse', '--verify', 'HEAD^{commit}'], deps)?.trim()
    : undefined;
  const localHeadSha = worktreeHead
    ? worktreeHead
    : worktreeHead === '' && localBranchExists
      // A successful `rev-parse` always prints an object id. Empty output is
      // only possible from a broken adapter; preserve compatibility there.
      ? (safeGit(deps, ['rev-parse', '--verify', `${branch}^{commit}`], repoDir)?.trim() ?? '')
      : worktreeHead === undefined && !worktreeRegistered && localBranchExists
        ? (safeGit(deps, ['rev-parse', '--verify', `${branch}^{commit}`], repoDir)?.trim() ?? '')
        : '';
  const remoteHeadSha = branch ? (safeGit(deps, ['rev-parse', '--verify', `refs/remotes/origin/${branch}^{commit}`], repoDir)?.trim() ?? '') : '';
  let remoteContainsHead = false;
  if (localHeadSha && remoteHeadSha) {
    if (remoteHeadSha === localHeadSha) {
      remoteContainsHead = true;
    } else {
      remoteContainsHead = safeGit(deps, ['merge-base', '--is-ancestor', localHeadSha, remoteHeadSha], repoDir) !== undefined;
    }
  }

  let commitsAhead: number | null = null;
  const ahead = branch ? safeGit(deps, ['rev-list', '--count', `origin/${baseBranch}..${branch}`], repoDir) : undefined;
  if (ahead !== undefined && /^\d+$/.test(ahead.trim())) commitsAhead = Number(ahead.trim());

  return { worktreeExists, worktreeDirty, dirtyStatus, localBranchExists, resourceStatusReadable, localHeadSha, remoteHeadSha, remoteContainsHead, commitsAhead, published: 'unknown' };
}

export function buildTerminalTaskTombstone(
  decision: TerminalInboxDecision,
  task: JsonRecord,
  actor: string,
  command: string,
  now: string,
): TerminalTaskTombstone {
  const contract = launchContract(task);
  return {
    schemaVersion: 1,
    issue: decision.issue,
    slug: decision.slug,
    branch: decision.branch,
    worktree: decision.worktree,
    prNumber: decision.prNumber,
    workflowOutcome: decision.workflowOutcome,
    resourceDisposition: decision.resourceDisposition,
    challengePairId: decision.challengePairId,
    challengeRole: decision.challengeRole,
    runEpoch: taskString(contract, 'runEpoch'),
    attempt: taskString(task, 'attempt'),
    ...(taskString(task, 'runId') ? { runId: taskString(task, 'runId') } : {}),
    ...(taskString(task, 'linearSyncedState') ? { linearSyncedState: taskString(task, 'linearSyncedState') } : {}),
    actor,
    command,
    createdAt: now,
    decisionStatus: decision.status,
    decisionReason: decision.refusalReason,
    task,
    pr: decision.pr.number ? decision.pr : undefined,
  };
}

export function tombstoneKey(tombstone: Pick<TerminalTaskTombstone, 'issue' | 'prNumber' | 'runEpoch' | 'attempt' | 'branch'>): string {
  return [tombstone.issue, tombstone.prNumber || tombstone.branch || 'no-pr', tombstone.runEpoch || 'no-epoch', tombstone.attempt || 'no-attempt']
    .join('|');
}

export async function writeTerminalTaskTombstone(
  stateFile: string,
  tombstone: TerminalTaskTombstone,
): Promise<void> {
  // 1. Append full tombstone to archive (HOK-3203)
  const stateDir = dirname(dirname(stateFile));
  appendTombstoneToArchive(stateDir, tombstone as unknown as Record<string, unknown>);

  // 2. Write compact form to hot state (HOK-3203)
  const compactTombstone = compactHotRecord(tombstone as unknown as Record<string, unknown>) as unknown as TerminalTaskTombstone;

  await mutateWorkflowState(stateFile, (state) => {
    const next = state ?? {};
    const key = tombstoneKey(tombstone);
    next.terminalTaskTombstones = { ...(next.terminalTaskTombstones ?? {}), [key]: compactTombstone };
    const history = next.terminalTaskHistory && typeof next.terminalTaskHistory === 'object' && !Array.isArray(next.terminalTaskHistory)
      ? { ...next.terminalTaskHistory }
      : {};
    const tasks = history.tasks && typeof history.tasks === 'object' && !Array.isArray(history.tasks) ? { ...history.tasks as JsonRecord } : {};
    tasks[tombstone.issue] = compactTombstone;
    history.tasks = tasks;
    if (tombstone.challengePairId) {
      const pairs = history.challengePairs && typeof history.challengePairs === 'object' && !Array.isArray(history.challengePairs) ? { ...history.challengePairs as JsonRecord } : {};
      const priorPair = pairs[tombstone.challengePairId];
      const pair = priorPair && typeof priorPair === 'object' && !Array.isArray(priorPair) ? { ...priorPair as JsonRecord } : {};
      pair[tombstone.challengeRole || tombstone.issue] = compactTombstone;
      pairs[tombstone.challengePairId] = pair;
      history.challengePairs = pairs;
    }
    next.terminalTaskHistory = history;
    return next;
  });

  // 3. Enforce byte cap (HOK-3203)
  const byteCap = parseInt(process.env.WAVEMILL_HOT_STATE_BYTE_CAP ?? '', 10) || DEFAULT_BYTE_CAP;
  const result = enforceHotStateByteCap({ stateFile, byteCap, keepFloor: 10 });
  if (result.warning) {
    console.warn(result.warning);
  }
}

/**
 * HOK-3373 ownership proof for the absent-resources reap: the key of another
 * row that names the same PR number or worktree path, or `''` when this row
 * owns them alone.
 */
export function otherRowOwningResources(state: WorkflowState, issue: string, prNumber: string, worktree: string): string {
  for (const [key, other] of Object.entries(state.tasks ?? {})) {
    if (key === issue || !other || typeof other !== 'object') continue;
    const otherPr = taskString(other as JsonRecord, 'pr');
    const otherWorktree = taskString(other as JsonRecord, 'worktree');
    if (prNumber && otherPr === prNumber) return key;
    if (worktree && otherWorktree === worktree) return key;
  }
  return '';
}

/**
 * HOK-3160: an arm is "delivered" when the PR merged, when a retired sibling
 * carries a merged/closed PR, or when the arm is PR-less and
 * explicitly abandoned. Only delivered arms are archive-and-reap eligible.
 */
export interface DecideTerminalTaskOptions {
  deps?: CleanupDeps;
  allowAbandon?: boolean;
  archiveAndReap?: boolean;
}

export function decideTerminalTask(
  state: WorkflowState,
  issue: string,
  repoDir: string,
  baseBranch: string,
  depsOrOptions: CleanupDeps | DecideTerminalTaskOptions = defaultCleanupDeps,
  allowAbandonArg = false,
  archiveAndReapArg = false,
): TerminalInboxDecision {
  // Back-compat: the positional (deps, allowAbandon, archiveAndReap) signature
  // and the options-bag signature are both accepted. The deps shape carries
  // `git` as a function; the options bag never does.
  const hasDepsShape = depsOrOptions !== undefined
    && typeof (depsOrOptions as CleanupDeps).git === 'function'
    && typeof (depsOrOptions as CleanupDeps).gh === 'function';
  const options: DecideTerminalTaskOptions = hasDepsShape
    ? { deps: depsOrOptions as CleanupDeps, allowAbandon: allowAbandonArg, archiveAndReap: archiveAndReapArg }
    : (depsOrOptions as DecideTerminalTaskOptions);
  const deps = options.deps ?? defaultCleanupDeps;
  const task = state.tasks?.[issue];
  if (!task) {
    throw new Error(`task ${issue} is not present in workflow state`);
  }
  const slug = taskString(task, 'slug') || basename(taskString(task, 'worktree')) || issue.toLowerCase();
  const branch = taskString(task, 'branch') || `task/${slug}`;
  const worktree = taskString(task, 'worktree');
  const prNumber = taskString(task, 'pr') || taskString(deliveryEvidence(task), 'prNumber');
  const outcome = settledOutcome(task) ?? 'active';
  const recordedOutcome = workflowOutcome(task);
  const disposition = resourceDisposition(task);
  const hold = retentionHold(task);
  // HOK-3201: a `keep` hold short-circuits every remote fetch so the dashboard
  // can render the kept list without any gh/git cost.
  if (hold === 'keep') {
    const recordedRole = taskString(task, 'challengeRole');
    const recordedPair = taskString(task, 'challengePairId');
    return {
      issue,
      slug,
      branch,
      worktree,
      prNumber,
      status: 'kept',
      refusalReason: 'kept_by_operator',
      workflowOutcome: outcome,
      resourceDisposition: disposition,
      challengeRole: recordedRole,
      challengePairId: recordedPair,
      pairEvidence: recordedRole && recordedPair ? 'task-metadata' : 'none',
      siblingPrNumber: '',
      siblingPrState: '',
      siblingTaskPresent: false,
      pr: unknownPr(prNumber),
      git: { worktreeExists: false, worktreeDirty: 'unknown', dirtyStatus: '', localBranchExists: false, localHeadSha: '', remoteHeadSha: '', remoteContainsHead: false, commitsAhead: null, published: 'unknown' },
      pane: { windowId: taskString(task, 'windowId'), paneState: taskString(task, 'paneState') || 'active', paneReleased: taskBoolean(task, 'paneReleased') || taskString(task, 'paneState') === 'released', intendedAction: 'none' },
      intendedActions: [],
      cleanupHold: hold,
    };
  }
  const pr = fetchPr(repoDir, prNumber, task, deps);
  const effectiveBase = taskString(launchContract(task), 'baseBranch') || baseBranch;
  let classified: ClassifyEvidence | undefined;
  if (deps.classify && outcome !== 'active') {
    try { classified = deps.classify({ worktreeDir: worktree, taskBranch: branch, baseBranch: effectiveBase, issue, pr: prNumber }, repoDir); }
    catch { /* classifier is evidence only; git facts below remain authoritative */ }
  }
  const git = collectGitEvidence(repoDir, task, branch, worktree, effectiveBase, deps);
  if (classified) Object.assign(git, { worktreeIdentity: classified.worktreeIdentity, verifiedTopLevel: classified.verifiedTopLevel });
  const prHead = pr.headRefOid || pr.mergeCommitOid;
  if (git.localHeadSha && prHead && git.localHeadSha === prHead) git.published = true;
  else if (git.localHeadSha && prHead) {
    const localChange = computeChangeIdentity(repoDir, git.localHeadSha, `origin/${effectiveBase}`);
    const prChange = computeChangeIdentity(repoDir, prHead, `origin/${effectiveBase}`);
    // An unresolved identity is neither proof of publication nor proof of
    // unique work. Keep the evidence unknown; the decision retains the task
    // (fails closed) and only verified unique work may archive and reap.
    git.published = localChange && prChange ? localChange.changeId === prChange.changeId : 'unknown';
  } else if (!git.localHeadSha && !git.worktreeExists && !git.localBranchExists
    && git.resourceStatusReadable !== false && prHead
    && (pr.state === 'MERGED' || pr.state === 'CLOSED')) {
    // With both local resources positively absent, a known terminal PR head
    // is the publication proof. An empty head without these facts is unknown.
    git.published = true;
  }
  // HOK-3209: resolve the sibling identity through the task-identity helpers
  // when `challengeRole` / `challengePairId` are missing from the row, then run
  // the expanded PR lookup chain. The merged (stored || inferred) values are
  const recordedRole = taskString(task, 'challengeRole');
  const recordedPair = taskString(task, 'challengePairId');
  const identity = resolveSiblingIdentity(task, issue);
  const sibPr = findSiblingPr(state, identity, { taskSlug: slug, repoDir, gh: deps.gh });
  let challengeRole = recordedRole;
  let challengePairId = recordedPair;
  let pairEvidence: TerminalInboxDecision['pairEvidence'] = identity.pairEvidence;
  if (identity.pairEvidence === 'inferred-from-task-id') {
    if (sibPr) {
      challengeRole = recordedRole || identity.role;
      challengePairId = recordedPair || identity.pairId;
    } else if (pr.state !== 'CLOSED' || !isChallengerTaskId(issue)) {
      // A challenger suffix identifies a pair arm even when its primary PR
      // cannot be found. A primary Linear ID alone is not enough to infer a
      // challenge pair, since solo tasks use the same ID shape.
      pairEvidence = 'none';
    }
  }
  const sibEvidence = sibPr
    ? fetchPr(repoDir, sibPr, state.tasks?.[identity.sibKey] ?? findHistoricalTask(state, identity.sibKey), deps)
    : unknownPr();
  const paneReleased = taskBoolean(task, 'paneReleased') || taskString(task, 'paneState') === 'released';

  const decision: TerminalInboxDecision = {
    issue,
    slug,
    branch,
    worktree,
    prNumber,
    status: 'refused',
    refusalReason: '',
    workflowOutcome: outcome,
    resourceDisposition: disposition,
    challengeRole,
    challengePairId,
    pairEvidence,
    siblingPrNumber: sibPr,
    siblingPrState: sibEvidence.state,
    siblingTaskPresent: Boolean(state.tasks?.[identity.sibKey]
      && resourceDisposition(state.tasks[identity.sibKey]!) !== 'reaped'),
    pr,
    git,
    pane: {
      windowId: taskString(task, 'windowId'),
      paneState: taskString(task, 'paneState') || 'active',
      paneReleased,
      intendedAction: paneReleased ? 'none' : 'release',
    },
    intendedActions: [],
    cleanupHold: hold,
  };

  if (disposition === 'reaped') {
    decision.status = 'already-reaped';
    decision.refusalReason = 'resources_already_reaped';
    return decision;
  }
  const prLessOutcome = workflowOutcome(task);
  const prLessLegacyTerminal = !prNumber && prLessOutcome === 'aborted';
  const legacyClosedOutcome = settledOutcome(task) === null && pr.state === 'CLOSED' && prLessOutcome === 'closed';
  if ((!prLessLegacyTerminal && settledOutcome(task) === null && !legacyClosedOutcome)
    || (!prLessLegacyTerminal && outcome === 'active' && !legacyClosedOutcome) || pr.state === 'OPEN') {
    decision.status = !prNumber && recordedOutcome === 'error'
      ? 'refused'
      : outcome === 'active' ? 'not-terminal' : 'refused';
    decision.refusalReason = pr.state === 'OPEN' ? 'pr_open' : 'workflow_active';
    return decision;
  }
  if (pr.baseRefName && pr.baseRefName !== effectiveBase) {
    decision.refusalReason = 'pr_base_mismatch';
    return decision;
  }
  // A task row pointing at a non-task ref does not establish which worktree
  // or branch belongs to this task. Treat its resource status as unreadable;
  // the classifier's safe_noop verdict remains evidence only.
  if (!prLessLegacyTerminal && !branch.startsWith('task/')) {
    decision.refusalReason = 'worktree_status_unreadable';
    return decision;
  }
  if (git.worktreeDirty === 'unknown') { decision.refusalReason = 'worktree_status_unreadable'; return decision; }
  if (!prLessLegacyTerminal && git.resourceStatusReadable === false) { decision.refusalReason = 'worktree_status_unreadable'; return decision; }
  if (!prLessLegacyTerminal && git.localBranchExists && !git.localHeadSha) { decision.refusalReason = 'worktree_status_unreadable'; return decision; }
  // An aborted outcome does not make an unknown lookup for a known PR safe to
  // reap. A missing PR number is a separate, supported PR-less aborted path.
  if (prNumber && pr.state === 'UNKNOWN') {
    decision.refusalReason = 'pr_state_unverifiable';
    return decision;
  }
  // Ownership only blocks the legacy absent-resources reap. Existing resources
  // do not change the integration ownership contract for this decision.
  const resourcesAbsent = !git.worktreeExists && !git.localBranchExists;
  const otherOwner = resourcesAbsent && !prLessLegacyTerminal ? otherRowOwningResources(state, issue, prNumber, worktree) : '';
  if (otherOwner) { decision.refusalReason = `resources_owned_by:${otherOwner}`; return decision; }

  // Keep the integration contract for PR-less error/aborted tasks; HOK-3680
  // owns changes to these cases. In particular, inspect status before applying
  // the existing remediation-evidence refusal.
  if (prLessLegacyTerminal) {
    decision.workflowOutcome = prLessOutcome;
    if (git.worktreeDirty === 'unknown') { decision.refusalReason = 'worktree_status_unreadable'; return decision; }
    if (git.worktreeDirty === true) {
      if (options.archiveAndReap && options.allowAbandon) {
        decision.status = 'would-archive-and-reap';
        decision.intendedActions = ['archive-residue', 'archive-artifacts', 'release-pane', 'write-tombstone', 'remove-local-worktree', 'remove-local-branch', 'remove-active-task-row'];
        decision.refusalReason = '';
        return decision;
      }
      decision.refusalReason = 'dirty_worktree';
      return decision;
    }
    if (prLessOutcome === 'error' && hasPendingRemediationEvidence(worktree, slug, issue, repoDir)) {
      decision.refusalReason = 'remediation_pending_review';
      return decision;
    }
    decision.workflowOutcome = prLessOutcome;
    return decidePrLessAbortedArm(decision, git, options.allowAbandon === true, options.archiveAndReap === true);
  }
  if (!prNumber) {
    decision.refusalReason = 'pr_state_unverifiable';
    return decision;
  }
  if (!git.localHeadSha && git.published !== true) {
    decision.refusalReason = 'worktree_status_unreadable';
    return decision;
  }
  if (pr.baseRefName && pr.baseRefName !== (taskString(launchContract(task), 'baseBranch') || baseBranch)) {
    decision.refusalReason = 'pr_base_mismatch';
    return decision;
  }
  const settled = settledOutcome(task);
  const terminalOutcome = pr.state === 'MERGED' || settled === 'aborted'
    || (pr.state === 'CLOSED' && (settled === 'aborted' || settled === 'closed' || legacyClosedOutcome));
  if (!terminalOutcome) { decision.refusalReason = 'pr_state_unverifiable'; return decision; }
  // A closed challenge-pair arm is the losing arm: it is released only once
  // its sibling merged and its own head is recoverably published, so no
  // unique work is lost (HOK-3680 owns changes). Only a solo closed task is
  // decided from its own outcome alone below.
  const closedPairArm = (pairEvidence !== 'none' || challengeRole !== '') && pr.state === 'CLOSED';
  if (closedPairArm && (!challengeRole || !challengePairId || !sibPr || sibEvidence.state !== 'MERGED')) {
    decision.refusalReason = 'closed_loser_sibling_not_merged';
    return decision;
  }
  if (git.published === 'unknown') {
    decision.refusalReason = 'worktree_status_unreadable';
    return decision;
  }
  if (closedPairArm && !git.remoteContainsHead && (!pr.headRefOid || pr.headRefOid !== git.localHeadSha)) {
    decision.refusalReason = 'closed_loser_head_unpublished';
    return decision;
  }
  const dirt = partitionTerminalDirtyStatus(git.dirtyStatus);
  const hasForeignDirt = dirt.foreign.length > 0;
  const uniqueWork = Boolean(git.localHeadSha) && git.published === false;
  decision.refusalReason = '';
  const hasOwnedEvidenceDirt = dirt.ownedUntrackedEvidence.length > 0 || dirt.ownedTrackedEvidence.length > 0;
  const hasOwnedUntrackedOutput = dirt.ownedUntrackedOutput.length > 0;
  const dirtUnclassified = git.worktreeDirty === true
    && !hasForeignDirt && !hasOwnedEvidenceDirt && !hasOwnedUntrackedOutput;
  decision.status = uniqueWork || hasForeignDirt || hasOwnedUntrackedOutput || dirtUnclassified ? 'would-archive-and-reap' : 'would-reap';
  decision.intendedActions = [
    ...(decision.status === 'would-archive-and-reap' ? ['archive-residue'] : []),
    'archive-artifacts', 'release-pane', 'write-tombstone',
    ...(git.worktreeExists ? ['remove-local-worktree'] : []),
    ...(git.localBranchExists ? ['remove-local-branch'] : []), 'remove-active-task-row',
  ];
  decision.recommendedCommand = `wavemill cleanup ${issue} --execute`;
  return decision;
}

/**
 * HOK-3089: a PR-less aborted/errored arm. Work that is already delivered or
 * published (no local branch, nothing ahead of base, or the remote carries the
 * head) is reaped like any delivered task. An unpublished head requires the
 * existing explicit abandon/archive authority; the settled outcome does not
 * change this PR-less path's authorization contract.
 */
function decidePrLessAbortedArm(decision: TerminalInboxDecision, git: GitEvidence, allowAbandon: boolean, archiveAndReap: boolean): TerminalInboxDecision {
  const reapActions = ['archive-artifacts', 'release-pane', 'write-tombstone', 'remove-local-worktree', 'remove-local-branch', 'remove-active-task-row'];
  if (!git.localBranchExists || git.commitsAhead === 0 || git.remoteContainsHead) {
    decision.status = 'would-reap';
    decision.intendedActions = reapActions;
    return decision;
  }
  if (!allowAbandon) {
    // HOK-3201: archive-and-reap is explicit authority to retire this
    // PR-less aborted arm; ordinary cleanup keeps the historical gate.
    if (archiveAndReap) {
      decision.status = 'would-archive-and-reap';
      decision.intendedActions = ['archive-residue', 'archive-unpublished-head', ...reapActions];
      return decision;
    }
    decision.refusalReason = 'aborted_pr_less_requires_abandon';
    return decision;
  }
  decision.status = 'would-abandon-aborted';
  decision.intendedActions = ['archive-unpublished-head', ...reapActions];
  return decision;
}

function isExecutable(status: TerminalInboxStatus): boolean {
  return (
    status === 'would-reap'
    || status === 'would-abandon-loser'
    || status === 'would-abandon-aborted'
    || status === 'would-archive-and-reap'
  );
}

/**
 * HOK-3160: when the decision calls for archive-and-reap, archive the
 * worktree residue BEFORE the destructive shell cleanup. Returns the
 * archive result; the caller must retain the task if `success` is false.
 */
function runArchiveResidueStep(decision: TerminalInboxDecision, context: CleanupExecuteContext, deps: CleanupDeps): ArchiveTaskResidueResult {
  return archiveTaskResidue({
    issue: decision.issue,
    worktree: decision.worktree,
    repoDir: context.repoDir,
    branch: decision.branch,
    baseBranch: context.baseBranch,
    prNumber: decision.prNumber,
    prHeadRef: decision.pr.headRefOid || decision.pr.mergeCommitOid,
    ...(deps.taskWorktreeStatus ? { taskWorktreeStatus: deps.taskWorktreeStatus.bind(deps) } : {}),
  });
}

/**
 * HOK-3201: set or clear the operator-driven `keep` hold on a terminal task.
 * A `keep` hold short-circuits every decision in `decideTerminalTask`, so the
 * unattended cleanup never auto-reaps the task even once its only residue is
 * dirt or an unpushed commit.
 *
 * `hold: 'keep'` sets `lifecycle.retention.hold = 'keep'` and records who/why.
 * `hold: null` clears the hold (and the retention metadata when the retention
 * block has no other content).
 *
 * The write is atomic through `mutateWorkflowState`; callers must emit the
 * operator event (`keep` / `unkeep`) separately so the HOK-3172 reconciler
 * and the monitor cadence throttle wake up on the next tick.
 */
export interface SetKeepHoldOptions {
  issue: string;
  repoDir: string;
  stateFile?: string;
  hold: 'keep' | null;
  reason?: string;
  actor?: string;
  now?(): string;
}

export interface SetKeepHoldResult {
  issue: string;
  hold: 'keep' | '';
  reason: string;
}

export async function setTerminalTaskKeepHold(options: SetKeepHoldOptions): Promise<SetKeepHoldResult> {
  const repoDir = resolve(options.repoDir);
  const stateFile = statePath(repoDir, options.stateFile);
  if (!existsSync(stateFile)) {
    throw new Error(`workflow state file not found: ${stateFile}`);
  }
  const now = (options.now ?? (() => new Date().toISOString()))();
  const actor = options.actor ?? 'operator';
  const reason = options.reason ?? '';
  await mutateWorkflowState(stateFile, (state) => {
    const next = state ?? {};
    const tasks = next.tasks ?? {};
    if (!tasks[options.issue]) {
      throw new Error(`task ${options.issue} is not present in workflow state`);
    }
    const task = { ...(tasks[options.issue] as JsonRecord) };
    const lifecycleObj = (task.lifecycle && typeof task.lifecycle === 'object' && !Array.isArray(task.lifecycle))
      ? { ...(task.lifecycle as JsonRecord) }
      : {};
    const retention = (lifecycleObj.retention && typeof lifecycleObj.retention === 'object' && !Array.isArray(lifecycleObj.retention))
      ? { ...(lifecycleObj.retention as JsonRecord) }
      : {};
    if (options.hold === 'keep') {
      retention.hold = 'keep';
      retention.setBy = actor;
      retention.setAt = now;
      if (reason) retention.reason = reason;
      lifecycleObj.retention = retention;
    } else {
      // Clear every field this helper writes on `keep`. A pre-existing
      // retention.reason set by another code path (e.g.
      // set_task_lifecycle_disposition) survives only when the previous
      // state had no `setBy` — i.e. the reason was not written by us.
      const operatorOwned = typeof retention.setBy === 'string' && retention.setBy.length > 0;
      delete retention.hold;
      delete retention.setBy;
      delete retention.setAt;
      if (operatorOwned) {
        delete retention.reason;
      }
      if (Object.keys(retention).length === 0) {
        delete lifecycleObj.retention;
      } else {
        lifecycleObj.retention = retention;
      }
    }
    task.lifecycle = lifecycleObj;
    task.updated = now;
    tasks[options.issue] = task;
    next.tasks = tasks;
    return next;
  });
  return {
    issue: options.issue,
    hold: options.hold === 'keep' ? 'keep' : '',
    reason: options.hold === 'keep' ? reason : '',
  };
}


export function discoverTerminalInboxIssues(state: WorkflowState): string[] {
  return Object.entries(state.tasks ?? {})
    .filter(([, task]) => isTerminalTask(task) && resourceDisposition(task) !== 'reaped')
    .map(([issue]) => issue)
    .sort();
}

export function writeDecisionArtifact(repoDir: string, decision: TerminalInboxDecision, now: string, out?: string): string {
  const dir = out ? dirname(resolve(repoDir, out)) : join(repoDir, '.wavemill', 'terminal-inbox-cleanup');
  mkdirSync(dir, { recursive: true });
  const safeNow = now.replace(/[:.]/g, '-');
  const path = out ? resolve(repoDir, out) : join(dir, `${decision.issue}-${safeNow}.json`);
  writeFileSync(path, `${JSON.stringify({ schemaVersion: 1, createdAt: now, decision }, null, 2)}\n`, 'utf-8');
  return path;
}

export async function cleanupTerminalInbox(options: CleanupOptions): Promise<TerminalInboxDecision[]> {
  const deps = options.deps ?? defaultCleanupDeps;
  const repoDir = resolve(options.repoDir);
  const stateFile = statePath(repoDir, options.stateFile);
  const baseBranch = options.baseBranch ?? 'auto/integration';
  const initial = readCleanupState(stateFile);
  const issues = options.inbox ? discoverTerminalInboxIssues(initial) : [options.issue ?? ''];
  if (!options.inbox && (!options.issue || !issuePattern.test(options.issue))) {
    throw new Error('cleanup requires either inbox or a valid issue id');
  }

  const decisions: TerminalInboxDecision[] = [];
  for (const issue of issues) {
    if (!issue) continue;
    const state = readCleanupState(stateFile);
    const archiveAndReap = options.archiveAndReap === true && !options.inbox;
    // HOK-3160: --archive-and-reap implies the abandon authority a PR-less
    // arm needs; the residue archive includes a bundle of its unpublished
    // commits so the HOK-3089 "no silent discard" rule still holds.
    const abandon = (options.abandon === true || archiveAndReap) && !options.inbox;
    let decision = decideTerminalTask(state, issue, repoDir, baseBranch, deps, abandon, archiveAndReap);
    const now = deps.now();
    if (options.execute || options.out) {
      writeDecisionArtifact(repoDir, decision, now, options.out && issues.length === 1 ? options.out : undefined);
    }
    if (options.execute && isExecutable(decision.status)) {
      const task = state.tasks?.[issue];
      if (!task) throw new Error(`task ${issue} disappeared before execution`);
      // HOK-3201: an inbox-execute that promoted a refusal to
      // would-archive-and-reap also needs the executor context to carry the
      // archive flag so the destructive cleanup resets the dirty tree first
      // and takes abandon authority for a PR-less head.
      const decisionArchives = decision.status === 'would-archive-and-reap';
      const context: CleanupExecuteContext = {
        repoDir,
        stateFile,
        baseBranch,
        session: initial.session ?? process.env.SESSION ?? 'wavemill',
        abandon: abandon || decisionArchives,
        archiveAndReap: archiveAndReap || decisionArchives,
      };
      // HOK-3160: run the archive step FIRST. A failure retains the task:
      // the destructive cleanup and the tombstone are skipped.
      if (decision.status === 'would-archive-and-reap') {
        const archiveResult = runArchiveResidueStep(decision, context, deps);
        if (!archiveResult.success) {
          decisions.push({ ...decision, status: 'refused', refusalReason: archiveResult.failureReason || 'archive_failed' });
          continue;
        }
        decision.archive = {
          path: archiveResult.archivePath,
          diffPath: archiveResult.diffPath,
          bundlePath: archiveResult.bundlePath,
          untrackedCount: archiveResult.untrackedCount,
          residueFingerprint: archiveResult.residueFingerprint,
        };
      }
      if ((decision.status === 'would-reap' || decision.status === 'would-archive-and-reap')
        && decision.worktree && existsSync(decision.worktree)
        && taskWorktreePathStatus(repoDir, decision.worktree).status === 'registered') {
        try {
          decision.evidenceArchiveFingerprint = archiveAndVerifyTaskEvidence(
            decision,
            context,
            decision.status === 'would-reap',
          );
        } catch {
          // Archival or its verification is a prerequisite for release. The
          // shell fallback cannot prove that the same evidence bytes were
          // archived, so preserve the task row and worktree for a later pass.
          decisions.push({ ...decision, status: 'refused', refusalReason: 'archive_failed' });
          continue;
        }
      }
      const tombstone = buildTerminalTaskTombstone(decision, task, 'cleanup-terminal-inbox', options.inbox ? 'cleanup inbox --execute' : `cleanup ${issue} --execute`, now);
      await writeTerminalTaskTombstone(stateFile, tombstone);
      deps.cleanup(decision, context);
      decisions.push({ ...decision, status: 'executed' });
    } else {
      decisions.push(decision);
    }
  }
  return decisions;
}

/**
 * HOK-3160: the stable 24h hard-ceiling fingerprint. Any terminal task that
 * remained retained for more than 24h after delivery is collapsed into a
 * single `needs decision` cleanup row suggesting `--archive-and-reap`.
 */
export const CLEANUP_CEILING_HOURS = 24;

function deliveryTimestamp(decision: TerminalInboxDecision): number | undefined {
  if (decision.pr.state === 'MERGED' && decision.pr.mergedAt) {
    const parsed = Date.parse(decision.pr.mergedAt);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

export interface FormatterContext {
  /** `now` injection for deterministic tests. Defaults to `Date.now`. */
  nowMs?(): number;
}

function isDeliveredAndArchived(decision: TerminalInboxDecision): boolean {
  if (decision.status !== 'already-reaped' && decision.status !== 'executed') return false;
  return decision.resourceDisposition === 'reaped';
}

function isAwaitingConfirm(decision: TerminalInboxDecision): boolean {
  return decision.status === 'refused' && decision.resourceDisposition === 'verification-required' && decision.pr.state === 'MERGED';
}

function retainedBeyondCeiling(decision: TerminalInboxDecision, nowMs: number): boolean {
  if (decision.status !== 'refused') return false;
  const delivered = deliveryTimestamp(decision);
  if (delivered === undefined) return false;
  const hoursSinceDelivery = (nowMs - delivered) / (1000 * 60 * 60);
  return hoursSinceDelivery > CLEANUP_CEILING_HOURS;
}

export function formatTerminalInboxDecisions(
  decisions: TerminalInboxDecision[],
  execute: boolean,
  context: FormatterContext = {},
): string {
  const nowMs = (context.nowMs ?? (() => Date.now()))();
  const lines = ['action\tissue\tpr\tbranch\treason'];
  let archivedCount = 0;
  let awaitingConfirmCount = 0;
  let ceilingCount = 0;
  for (const decision of decisions) {
    if (isDeliveredAndArchived(decision)) {
      archivedCount += 1;
      continue;
    }
    if (isAwaitingConfirm(decision)) {
      awaitingConfirmCount += 1;
      lines.push([
        'merged-awaiting-confirm',
        decision.issue,
        decision.prNumber ? `#${decision.prNumber}` : '-',
        decision.branch || '-',
        'close-to-finish',
      ].join('\t'));
      continue;
    }
    if (retainedBeyondCeiling(decision, nowMs)) {
      ceilingCount += 1;
      lines.push([
        'needs-decision',
        decision.issue,
        decision.prNumber ? `#${decision.prNumber}` : '-',
        decision.branch || '-',
        decision.recommendedCommand || '-',
      ].join('\t'));
      continue;
    }
    const action = execute && isExecutable(decision.status) ? 'execute' : decision.status;
    lines.push([
      action,
      decision.issue,
      decision.prNumber ? `#${decision.prNumber}` : '-',
      decision.branch || '-',
      decision.refusalReason || '-',
    ].join('\t'));
  }
  if (archivedCount > 0) {
    lines.push(`aggregate\t${archivedCount} task${archivedCount === 1 ? '' : 's'} delivered and archived`);
  }
  const counts = decisions.reduce<Record<string, number>>((acc, decision) => {
    acc[decision.status] = (acc[decision.status] ?? 0) + 1;
    return acc;
  }, {});
  if (awaitingConfirmCount > 0) counts['merged-awaiting-confirm'] = awaitingConfirmCount;
  if (ceilingCount > 0) counts['needs-decision'] = ceilingCount;
  lines.push(`summary\t${Object.entries(counts).map(([status, count]) => `${status}=${count}`).join(',') || 'none'}`);
  return lines.join('\n');
}
