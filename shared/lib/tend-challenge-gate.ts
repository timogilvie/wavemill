import { parseTaskId } from './task-identity.ts';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readActiveChallengeComparisons, type StoredChallengeComparison } from './challenge-comparison.ts';
import { getChallengeConfig, getChallengeEvalHardFailureRetryMaxAttempts, getChallengeGateConfig } from './config.ts';
// HOK-3255: the escalated-eval projection predicate lives in the failure
// policy, so the gate and the ready watchdog share one definition.
import { isEscalatedEvalFailure } from './failure-policy.ts';
import { errorMessage } from './error-utils.ts';
import { normalizeJobs, type MillJob } from './job-tracker.ts';
import { runIdStartedAt } from './attempt-identity.ts';
import { resolveTaskArtifact } from './task-artifact-lookup.ts';
import { readWorkflowState, workflowTaskEntries, type TaskRecord } from './workflow-state.ts';
import { listOpenIssuesByIdentifierPrefix, type LinearIssueSummary } from './linear.ts';
import type { PrMetadata } from './pr-metadata.ts';
import { WM_LABELS } from './pr-state-labels.ts';
import { escapeShellArg, execShellCommand } from './shell-utils.ts';
import { resolveEffectiveChallengeRole } from './challenge-role-utils.ts';
import { getTaskProgress, type TaskProgress, type TaskProgressGatherOptions } from './task-progress.ts';
import { isChallengeArmPendingState } from './challenge-execution-contract.ts';

export type ChallengeRole = 'primary' | 'challenger';
export const UNRESOLVABLE_REASONS = [
  'orphan-sibling',
  'sibling-eval-hard-failed',
  'both-eval-hard-failed',
  'sibling-challenge-aborted',
  'both-challenge-aborted',
  // HOK-3128: a tracked no-PR arm has shown no agent progress past the stall
  // grace (agent exited / lost), so it will never supply a comparison.
  'sibling-stalled',
] as const;
export type UnresolvableReason = typeof UNRESOLVABLE_REASONS[number];
export type AutoCloseRefusalReason =
  | 'missing_evidence_id'
  | 'missing_or_invalid_comparison'
  | 'missing_winner_pr'
  | 'missing_loser_pr'
  | 'winner_equals_loser'
  | 'non_decisive_comparison'
  | 'pr_identity_mismatch';

export interface AutoCloseEligibilityResult {
  eligible: boolean;
  refusal?: AutoCloseRefusalReason;
}

export interface ChallengeLoserCleanupCandidate {
  loserPr: number;
  winnerPr: number;
  evidenceId: string;
  pairId: string;
}

const BRANCH_NAME_PATTERN = /^[a-zA-Z0-9._/-]+$/;
const ORPHAN_PAIR_GRACE_MS = 60_000;
/**
 * HOK-3128: how long a tracked, no-PR sibling may go without agent progress
 * before the gate stops treating it as work in flight. Matches the
 * task-progress primitive's default stall threshold (30m) so the gate and the
 * observer agree on "stalled", and comfortably exceeds the monitor's own
 * dirty-handoff relaunch window so the monitor terminalizes first when it can.
 */
export const SIBLING_PROGRESS_GRACE_MS = 30 * 60_000;
/** Fresh agent states that mean the arm is working or owned by a human. */
const LIVE_AGENT_STATES: ReadonlySet<string> = new Set([
  'working',
  'waiting',
  'approval-needed',
  'blocked',
  'policy-denied',
]);
const DEFAULT_HARD_FAILURE_RETRY_MAX = 2;
const UNRESOLVABLE_REASON_SET = new Set<string>(UNRESOLVABLE_REASONS);
const warnedInvalidChallengeRoleKeys = new Set<string>();

interface ChallengePairInfo {
  pairId: string;
  role: ChallengeRole;
  issueId: string;
  branch: string | null;
  updatedAt: number | null;
}

export interface TaskEvalState {
  issueId: string;
  prNumber: number | null;
  role: ChallengeRole;
  branch: string | null;
  challengeStage: string | null;
  model: string | null;
  updatedAt: number | null;
  evalFailed: boolean;
  evalCompleted: boolean;
  evalHardFailureRetryCount: number;
  comparisonState: string | null;
  /**
   * Set when an arm hit a terminal launch failure (unknown model ID, prompt
   * larger than the context window). Such an arm never produces a PR, so the
   * eval-based hard-failure signals never fire and the pair would otherwise sit
   * at `pair-unresolved:no-comparison` forever, blocking the merge lane.
   */
  challengeAborted: string | null;
  challengeAbortedDetail: string | null;
  challengeAbortedNextAction: string | null;
  challengeAbortedStage: string | null;
  challengeExecutionIntent?: Record<string, unknown>;
  /** Set to true when the challenger arm is actually launched (P0.6, HOK-2798). */
  challengerLaunched?: boolean;
  /**
   * True when this task carries a nested `challengeArms[]` entry in the
   * `awaiting_fork` state (HOK-2813). The challenger is planned but not yet
   * materialised — it legitimately has no task entry, worktree, pane, or PR,
   * and must not be treated as a missing/orphaned side.
   */
  hasPendingChallengeArm?: boolean;
  /**
   * Inputs for the shared task-progress primitive (HOK-3128). Optional so
   * hand-built fixtures keep compiling; populated from workflow state.
   */
  phase?: string | null;
  slug?: string | null;
  worktree?: string | null;
  lifecycle?: TaskProgressLifecycle;
}

type TaskProgressLifecycle = NonNullable<NonNullable<TaskProgressGatherOptions['task']>['lifecycle']>;

export interface PairTaskState {
  primary?: TaskEvalState;
  challenger?: TaskEvalState;
}

export interface WorkflowStateChallengeData {
  challengePairMap: Map<number, ChallengePairInfo>;
  taskStateByPair: Map<string, PairTaskState>;
  activeJobsByPair: Map<string, MillJob[]>;
}

interface ChallengeEligiblePr {
  number: number;
  title: string;
  headRefName: string;
  createdAt: string;
  labels: Array<{ name: string }>;
}

export interface ChallengeEligibleWorkItem {
  pr: ChallengeEligiblePr;
  metadata: PrMetadata;
}

export interface ChallengeBlockedCandidate {
  number: number;
  title: string;
  headBranch: string;
  reason: string;
}

export interface ChallengeGateDeps {
  linearSiblingLookup?: (identifierRoot: string) => Promise<LinearIssueSummary[]>;
  branchExists?: (branch: string, repoDir: string) => boolean | Promise<boolean>;
}

interface ChallengeGateRuntimeDeps {
  linearSiblingLookup: (identifierRoot: string) => Promise<LinearIssueSummary[]>;
  branchExists: (branch: string, repoDir: string) => Promise<boolean>;
  linearCache: Map<string, Promise<LinearIssueSummary[]>>;
  branchCache: Map<string, Promise<boolean>>;
}

type PendingSignal =
  | { kind: 'linear-sibling'; value: string }
  | { kind: 'branch-twin'; value: string };

type PendingSignalResult =
  | { kind: 'none' }
  | { kind: 'signals'; signals: PendingSignal[] }
  | { kind: 'lookup-error'; source: 'linear' | 'branch'; message: string };

/** Options for overriding gate behaviour in tests or specialized callers. */
export interface ChallengeGateOptions extends ChallengeGateDeps {
  /** Returns current epoch-ms; defaults to Date.now(). */
  nowMs?: () => number;
  /** Minimum age (seconds) a PR must reach before it is eligible for tend. */
  coolOffSeconds?: number;
  /** Pre-fetched list of remote branch names (skips git ls-remote call). */
  remoteBranches?: string[];
  /** Custom remote-branch lister; replaces the default git ls-remote call. */
  listRemoteBranches?: (repoDir: string) => string[];
  /**
   * HOK-3128: progress probe for a tracked no-PR sibling. Defaults to
   * `probeSiblingProgress` (the shared task-progress primitive).
   */
  getSiblingProgress?: SiblingProgressProbe;
}

export type SiblingProgressProbe = (
  repoDir: string,
  sibling: TaskEvalState,
  now: Date,
) => TaskProgress | null;

export interface ChallengeClassificationOptions {
  activeJobsByPair?: Map<string, MillJob[]>;
  taskStateByPair?: Map<string, PairTaskState>;
  evalHardFailureRetryMax?: number;
  siblingLive?: boolean;
  /**
   * HOK-3128: the tracked no-PR sibling has shown no agent progress past the
   * grace (see `isNoPrSiblingStalled`), so the pair can never compare.
   */
  siblingStalled?: boolean;
  nowMs?: number;
  orphanGraceMs?: number;
}

export type ChallengeGate =
  | { kind: 'not-in-challenge' }
  | { kind: 'pair-unresolved'; pairId: string; otherPr: number | null; reason: string }
  | { kind: 'cool-off'; reason: string }
  | { kind: 'winner'; pairId: string; loserPr: number | null; autoMerge: boolean }
  /**
   * HOK-3147: the pair was voided (`invalid_challenge`) because the *other*
   * arm was retired for an infrastructure failure and its PR is closed. There
   * is no winner; this PR merges as an unchallenged PR would.
   */
  | { kind: 'challenge-void'; pairId: string }
  | {
      kind: 'loser';
      pairId: string;
      winnerPr: number;
      loserPr: number;
      evidenceId: string;
    };

export function evaluateAutoCloseEligibility(input: {
  loserPr: number | null;
  winnerPr: number | null;
  comparisonOutcome?: string;
  evidenceId?: string;
}): AutoCloseEligibilityResult {
  if (!input.evidenceId) {
    return { eligible: false, refusal: 'missing_evidence_id' };
  }

  if (typeof input.winnerPr !== 'number' || !Number.isInteger(input.winnerPr) || input.winnerPr <= 0) {
    return { eligible: false, refusal: 'missing_winner_pr' };
  }

  if (typeof input.loserPr !== 'number' || !Number.isInteger(input.loserPr) || input.loserPr <= 0) {
    return { eligible: false, refusal: 'missing_loser_pr' };
  }

  if (input.winnerPr === input.loserPr) {
    return { eligible: false, refusal: 'winner_equals_loser' };
  }

  // If no comparisonOutcome is specified, assume it's a decisive comparison (legacy behavior)
  // Only reject if it's explicitly marked as non-decisive.
  //
  // HOK-2970: `invalid_challenge` sits in this set because auto-resolution
  // now emits it for pairs whose losing arm was actually invalid (root cause
  // HOK-3006); the `forfeit`/`double-forfeit` phantom-win path is the bug
  // that patch retires. `isDecisiveChallengeComparison` additionally rejects
  // any row that carries `invalidChallenge: true` or a `quarantined` marker,
  // which is the defense-in-depth for legacy rows on disk.
  const outcome = input.comparisonOutcome ?? 'compared';
  const nonDecisiveOutcomes = new Set(['invalid', 'inconclusive', 'invalid_challenge', 'double-forfeit', 'skipped']);
  if (nonDecisiveOutcomes.has(outcome)) {
    return { eligible: false, refusal: 'non_decisive_comparison' };
  }

  return { eligible: true };
}

export function loadWorkflowStateChallengePairs(repoDir: string): Map<number, ChallengePairInfo> {
  return loadWorkflowStateChallengeData(repoDir).challengePairMap;
}

export function loadWorkflowStateChallengeData(repoDir: string): WorkflowStateChallengeData {
  const statePath = join(repoDir, '.wavemill', 'workflow-state.json');
  if (!existsSync(statePath)) {
    return {
      challengePairMap: new Map(),
      taskStateByPair: new Map(),
      activeJobsByPair: new Map(),
    };
  }

  try {
    const parsed = readWorkflowState(statePath);
    if (!parsed) {
      throw new Error('not a readable JSON object');
    }
    const challengePairMap = new Map<number, ChallengePairInfo>();
    const taskStateByPair = new Map<string, PairTaskState>();
    const activeJobsByPair = buildActiveJobsByPair(normalizeJobs(parsed));

    for (const [issueId, task] of workflowTaskEntries(parsed)) {
      const prNumber = parseWorkflowStatePr(task.pr);
      if (typeof task.challengePairId === 'string' && task.challengePairId.trim()) {
        const pairId = task.challengePairId.trim();
        const role = resolveEffectiveChallengeRole(issueId, pairId, task.challengeRole);
        if (!role) {
          const warnKey = `${pairId}:${issueId}`;
          if (!warnedInvalidChallengeRoleKeys.has(warnKey)) {
            warnedInvalidChallengeRoleKeys.add(warnKey);
            console.warn(`[tend-challenge-gate] Skipping challenge task ${issueId} for pair ${pairId}: invalid challengeRole ${JSON.stringify(task.challengeRole)}`);
          }
          continue;
        }
        const updatedAt = parseWorkflowStateTimestamp(task.updated);
        const branch = typeof task.branch === 'string' ? task.branch : null;
        const info: ChallengePairInfo = {
          pairId,
          role,
          issueId,
          branch,
          updatedAt,
        };
        if (prNumber !== null) {
          challengePairMap.set(prNumber, info);
        }

        const pairTaskState = taskStateByPair.get(pairId) ?? {};
        pairTaskState[role] = {
          issueId,
          prNumber,
          role,
          branch,
          challengeStage: typeof task.challengeStage === 'string' && task.challengeStage
            ? task.challengeStage
            : null,
          model: stageVariedModel(task),
          updatedAt,
          evalFailed: task.evalFailed === true,
          evalCompleted: task.evalCompleted === true,
          evalHardFailureRetryCount: parseNonNegativeInteger(task.evalHardFailureRetryCount),
          comparisonState: typeof task.comparisonState === 'string' ? task.comparisonState : null,
          ...projectArmAbort(repoDir, issueId, pairId, role, task),
          challengeExecutionIntent: typeof task.challengeExecutionIntent === 'object' && task.challengeExecutionIntent !== null && !Array.isArray(task.challengeExecutionIntent)
            ? task.challengeExecutionIntent as Record<string, unknown>
            : undefined,
          challengerLaunched: task.challengerLaunched === true,
          hasPendingChallengeArm: taskHasPendingChallengeArm(task),
          phase: typeof task.phase === 'string' && task.phase ? task.phase : null,
          slug: typeof task.slug === 'string' && task.slug ? task.slug : null,
          worktree: typeof task.worktree === 'string' && task.worktree ? task.worktree : null,
          ...(typeof task.lifecycle === 'object' && task.lifecycle !== null && !Array.isArray(task.lifecycle)
            ? { lifecycle: task.lifecycle as TaskProgressLifecycle }
            : {}),
        };
        taskStateByPair.set(pairId, pairTaskState);
      }
    }

    return {
      challengePairMap,
      taskStateByPair,
      activeJobsByPair,
    };
  } catch (error) {
    console.warn(`[tend-challenge-gate] Failed to read workflow-state.json: ${errorMessage(error)}`);
    return {
      challengePairMap: new Map(),
      taskStateByPair: new Map(),
      activeJobsByPair: new Map(),
    };
  }
}

export type ArmAbortProjection = Pick<
  TaskEvalState,
  'challengeAborted' | 'challengeAbortedDetail' | 'challengeAbortedNextAction' | 'challengeAbortedStage'
>;

function textOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

/**
 * An arm's `.challenge-aborted.json` (live feature dir, then archive), or
 * `null` when it is missing, malformed, names another arm, or predates the
 * run `runId` identifies. Artifacts without a pair or role, and rows without a
 * run id, are owned by the path they were found at.
 */
export function readArmAbortArtifact(input: {
  repoDir: string;
  taskKey: string;
  pairId: string;
  role: ChallengeRole;
  slug?: string;
  worktree?: string;
  runId?: string;
}): { abort: ArmAbortProjection; model: string | null; abortedAt: number | null } | null {
  try {
    const found = resolveTaskArtifact({
      issueId: input.taskKey,
      repoDir: input.repoDir,
      artifactName: '.challenge-aborted.json',
      ...(input.slug ? { slug: input.slug } : {}),
      ...(input.worktree ? { worktreeDir: input.worktree } : {}),
    });
    if (!found) return null;
    const artifact = JSON.parse(readFileSync(found.path, 'utf-8')) as Record<string, unknown>;
    const reason = textOrNull(artifact.reason);
    if (!reason) return null;
    if ((textOrNull(artifact.pairId) ?? input.pairId) !== input.pairId) return null;
    if ((textOrNull(artifact.role) ?? input.role) !== input.role) return null;
    const abortedAt = parseWorkflowStateTimestamp(artifact.abortedAt);
    const runStartedAt = runIdStartedAt(input.runId);
    if (runStartedAt !== null && (abortedAt === null || abortedAt < runStartedAt)) return null;
    return {
      abort: {
        challengeAborted: reason,
        challengeAbortedDetail: textOrNull(artifact.detail),
        challengeAbortedNextAction: textOrNull(artifact.nextAction),
        challengeAbortedStage: textOrNull(artifact.stage),
      },
      model: textOrNull(artifact.model),
      abortedAt,
    };
  } catch {
    return null;
  }
}

/**
 * The one answer to "was this arm retired?" (HOK-3563): the row's stamp, else
 * the arm's abort artifact. A row that lost its stamp stays retired, so its
 * green sibling never waits on a comparison that cannot happen.
 */
function projectArmAbort(
  repoDir: string,
  taskKey: string,
  pairId: string,
  role: ChallengeRole,
  task: TaskRecord,
): ArmAbortProjection {
  const stamped: ArmAbortProjection = {
    challengeAborted: textOrNull(task.challengeAborted),
    challengeAbortedDetail: textOrNull(task.challengeAbortedDetail),
    challengeAbortedNextAction: textOrNull(task.challengeAbortedNextAction),
    challengeAbortedStage: textOrNull(task.challengeAbortedStage),
  };
  if (stamped.challengeAborted) return stamped;
  return readArmAbortArtifact({
    repoDir,
    taskKey,
    pairId,
    role,
    slug: task.slug,
    worktree: task.worktree,
    runId: task.runId,
  })?.abort ?? stamped;
}

/**
 * True when a raw workflow-state task record carries a nested `challengeArms[]`
 * entry in a pending state (`awaiting_fork` or `awaiting_expanded_route`).
 * Such an arm is planned work, not a task: it has no `.tasks` entry, worktree,
 * pane, or PR until the fork trigger fires, so every missing-side/orphan
 * classifier must treat the pair as intact-but-deferred. An arm in
 * `materializing` is mid-fork and is deliberately *not* pending.
 */
export function taskHasPendingChallengeArm(task: { challengeArms?: unknown }): boolean {
  const arms = task.challengeArms;
  if (!Array.isArray(arms)) {
    return false;
  }
  return arms.some((arm) =>
    typeof arm === 'object'
    && arm !== null
    && isChallengeArmPendingState((arm as { challengeArmState?: unknown }).challengeArmState));
}

/**
 * True when a pair's challenger side is legitimately absent because it is
 * still nested on the primary as a pending arm (`awaiting_fork` or
 * `awaiting_expanded_route`).
 */
export function pairHasPendingChallengeArm(pairState: PairTaskState | undefined): boolean {
  return pairState?.primary?.hasPendingChallengeArm === true && !pairState.challenger;
}

function stageVariedModel(task: TaskRecord): string | null {
  const stage = typeof task.challengeStage === 'string' ? task.challengeStage : '';
  if ((stage === 'plan' || stage === 'planning' || stage === 'planner') && typeof task.plannerModel === 'string') {
    return task.plannerModel;
  }
  if ((stage === 'review' || stage === 'reviewer') && typeof task.reviewerModel === 'string') {
    return task.reviewerModel;
  }
  if (typeof task.challengeModel === 'string') {
    return task.challengeModel;
  }
  return typeof task.coderModel === 'string' ? task.coderModel : null;
}

function parseWorkflowStatePr(value: unknown): number | null {
  if (typeof value === 'number' && Number.isInteger(value)) {
    return value;
  }

  if (typeof value === 'string' && /^\d+$/.test(value)) {
    return Number(value);
  }

  return null;
}

function parseWorkflowStateTimestamp(value: unknown): number | null {
  if (typeof value !== 'string') {
    return null;
  }
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : parsed;
}

function parseNonNegativeInteger(value: unknown): number {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0) {
    return value;
  }
  if (typeof value === 'string' && /^\d+$/.test(value)) {
    return Number(value);
  }
  return 0;
}

function buildActiveJobsByPair(jobs: Record<string, MillJob>): Map<string, MillJob[]> {
  const activeJobsByPair = new Map<string, MillJob[]>();
  for (const job of Object.values(jobs)) {
    if (job.pairId && job.status === 'running') {
      const pairJobs = activeJobsByPair.get(job.pairId) ?? [];
      pairJobs.push(job);
      activeJobsByPair.set(job.pairId, pairJobs);
    }
  }
  return activeJobsByPair;
}

export function classifyChallengeState(
  prNumber: number,
  metadata: PrMetadata | null,
  challengePairMap: Map<number, ChallengePairInfo>,
  comparisons: StoredChallengeComparison[],
  autoMerge: boolean,
  allPrNumbers: Set<number>,
  options: ChallengeClassificationOptions = {},
): ChallengeGate {
  const workflowStatePair = challengePairMap.get(prNumber);
  const pairId = metadata?.challengePairId ?? workflowStatePair?.pairId;

  if (!pairId) {
    return { kind: 'not-in-challenge' };
  }

  if (
    metadata?.challengePairId &&
    workflowStatePair?.pairId &&
    metadata.challengePairId !== workflowStatePair.pairId
  ) {
    console.warn(
      `[tend-challenge-gate] PR #${prNumber} pair mismatch: metadata=${metadata.challengePairId} workflow=${workflowStatePair.pairId}`,
    );
  }

  const relevantComparisons = comparisons
    .filter((comparison) => comparison.challengePairId === pairId)
    .sort((a, b) => b.timestamp.localeCompare(a.timestamp));

  if (relevantComparisons.length === 0) {
    const otherPr = findOtherOpenPr(pairId, prNumber, challengePairMap, allPrNumbers);
    const pairState = options.taskStateByPair?.get(pairId);
    if (hasRunningComparison(pairId, pairState, options.activeJobsByPair)) {
      return {
        kind: 'pair-unresolved',
        pairId,
        otherPr,
        reason: 'pair-unresolved:comparison-in-progress',
      };
    }

    const hardFailureState = classifyPairUnresolvableState(pairState, options.evalHardFailureRetryMax ?? DEFAULT_HARD_FAILURE_RETRY_MAX);
    if (hardFailureState) {
      return {
        kind: 'pair-unresolved',
        pairId,
        otherPr,
        reason: `pair-unresolved:${hardFailureState}`,
      };
    }

    if (pairHasPendingChallengeArm(pairState)) {
      return {
        kind: 'pair-unresolved',
        pairId,
        otherPr,
        reason: 'pair-unresolved:challenger-awaiting-fork',
      };
    }

    if (options.siblingStalled) {
      // HOK-3128: both arms are tracked, but the no-PR one has shown no agent
      // progress past the grace. Without this exit a dead arm (e.g. a
      // challenger parked on a dirty-tree coding handoff after its agent
      // exited) holds a green primary at `no-comparison` forever.
      return {
        kind: 'pair-unresolved',
        pairId,
        otherPr,
        reason: 'pair-unresolved:sibling-stalled',
      };
    }

    if (isOrphanedPair(pairState, otherPr, options.siblingLive ?? false, options.nowMs, options.orphanGraceMs)) {
      return {
        kind: 'pair-unresolved',
        pairId,
        otherPr,
        reason: 'pair-unresolved:orphan-sibling',
      };
    }

    return {
      kind: 'pair-unresolved',
      pairId,
      otherPr,
      reason: 'pair-unresolved:no-comparison',
    };
  }

  const latestComparison = relevantComparisons[0];
  if (isVoidedBySiblingRetirement(prNumber, pairId, latestComparison, workflowStatePair?.role, challengePairMap, allPrNumbers)) {
    return { kind: 'challenge-void', pairId };
  }
  if (
    latestComparison.comparisonOutcome === 'invalid' ||
    latestComparison.comparisonOutcome === 'inconclusive' ||
    latestComparison.comparisonOutcome === 'invalid_challenge' ||
    latestComparison.invalidChallenge
  ) {
    return {
      kind: 'pair-unresolved',
      pairId,
      otherPr: findOtherOpenPr(pairId, prNumber, challengePairMap, allPrNumbers),
      reason: latestComparison.invalidChallenge || latestComparison.comparisonOutcome === 'invalid_challenge'
        ? `pair-unresolved:invalid-challenge:${latestComparison.invalidChallengeReason ?? 'unknown'}`
        : `pair-unresolved:${latestComparison.comparisonOutcome}-comparison`,
    };
  }

  if (latestComparison.comparisonOutcome === 'double-forfeit') {
    return {
      // A double-forfeit deliberately names no winner. Treating both sides as
      // losers sends both PRs to Tend's destructive loser-cleanup path. Keep
      // the work intact for an operator to repair or compare manually.
      kind: 'pair-unresolved',
      pairId,
      otherPr: findOtherOpenPr(pairId, prNumber, challengePairMap, allPrNumbers),
      reason: 'pair-unresolved:double-forfeit-comparison',
    };
  }

  if (relevantComparisons.some((comparison) => comparison.winner !== latestComparison.winner)) {
    console.warn(
      `[tend-challenge-gate] Pair ${pairId} has conflicting comparison winners; using latest record at ${latestComparison.timestamp}`,
    );
  }

  const role = resolvePrRole(prNumber, latestComparison, workflowStatePair?.role);
  if (!role) {
    return {
      kind: 'pair-unresolved',
      pairId,
      otherPr: findOtherOpenPr(pairId, prNumber, challengePairMap, allPrNumbers),
      reason: 'pair-unresolved:unknown-role',
    };
  }

  const winnerPr = latestComparison.winner === 'primary'
    ? parsePrNumberFromUrl(latestComparison.primaryPrUrl)
    : parsePrNumberFromUrl(latestComparison.challengerPrUrl);
  const loserPr = latestComparison.winner === 'primary'
    ? parsePrNumberFromUrl(latestComparison.challengerPrUrl)
    : parsePrNumberFromUrl(latestComparison.primaryPrUrl);

  if (role === latestComparison.winner) {
    return {
      kind: 'winner',
      pairId,
      loserPr: loserPr ?? findOtherOpenPr(pairId, prNumber, challengePairMap, allPrNumbers),
      autoMerge,
    };
  }

  // Check if we have concrete, distinct winner and loser PRs
  // Missing PR identities must remain operator-actionable and never trigger auto-close
  if (!winnerPr) {
    return {
      kind: 'pair-unresolved',
      pairId,
      otherPr: findOtherOpenPr(pairId, prNumber, challengePairMap, allPrNumbers),
      reason: `pair-unresolved:missing-winner:${pairId}`,
    };
  }

  if (!loserPr || winnerPr === loserPr) {
    return {
      kind: 'pair-unresolved',
      pairId,
      otherPr: findOtherOpenPr(pairId, prNumber, challengePairMap, allPrNumbers),
      reason: `pair-unresolved:missing-loser:${pairId}`,
    };
  }

  // Validate that we have the eligibility to automatically close based on comparison
  const eligibilityCheck = evaluateAutoCloseEligibility({
    loserPr,
    winnerPr,
    comparisonOutcome: latestComparison.comparisonOutcome,
    evidenceId: latestComparison.timestamp,
  });

  if (!eligibilityCheck.eligible) {
    return {
      kind: 'pair-unresolved',
      pairId,
      otherPr: findOtherOpenPr(pairId, prNumber, challengePairMap, allPrNumbers),
      reason: `pair-unresolved:ineligible-close:${eligibilityCheck.refusal ?? 'unknown'}`,
    };
  }

  return {
    kind: 'loser',
    pairId,
    winnerPr,
    loserPr,
    evidenceId: latestComparison.timestamp,
  };
}

export async function applyChallengePairGates<T extends ChallengeEligibleWorkItem>(
  eligibleItems: T[],
  blocked: ChallengeBlockedCandidate[],
  repoDir: string,
  options: ChallengeGateOptions = {},
): Promise<{ eligible: T[]; blocked: ChallengeBlockedCandidate[]; losers: number[]; loserCleanupCandidates: ChallengeLoserCleanupCandidate[] }> {
  const allPrNumbers = new Set([
    ...eligibleItems.map((item) => item.pr.number),
    ...blocked.map((item) => item.number),
  ]);
  const { challengePairMap, taskStateByPair, activeJobsByPair } = loadWorkflowStateChallengeData(repoDir);

  let comparisons: StoredChallengeComparison[];
  try {
    comparisons = readActiveChallengeComparisons(join(repoDir, '.wavemill', 'evals'));
  } catch (error) {
    console.warn(`[tend-challenge-gate] Failed to read challenge comparisons: ${errorMessage(error)}`);
    comparisons = [];
  }

  const autoMerge = getChallengeConfig(repoDir).autoMergeWinner ?? false;
  const gateConfig = getChallengeGateConfig(repoDir);
  const coolOffSeconds = options.coolOffSeconds ?? gateConfig.coolOffSeconds;
  const nowMs = options.nowMs ?? (() => Date.now());
  const evalHardFailureRetryMax = getChallengeEvalHardFailureRetryMaxAttempts(repoDir);

  const remoteBranches = options.remoteBranches
    ?? (options.listRemoteBranches
      ? options.listRemoteBranches(repoDir)
      : listRemoteTaskBranches(repoDir));
  const remoteBranchSet = new Set(remoteBranches);
  const runtimeDeps = createRuntimeDeps(options, async (branch) => remoteBranchSet.has(branch));

  const nextEligible: T[] = [];
  const nextBlocked = [...blocked];
  const losers = new Set<number>();
  const loserCleanupCandidates: ChallengeLoserCleanupCandidate[] = [];

  for (const item of eligibleItems) {
    const siblingBranch = getSiblingBranch(item.pr.headRefName);
    const hasSiblingBranch = Boolean(siblingBranch && remoteBranchSet.has(siblingBranch));
    const pairInfo = challengePairMap.get(item.pr.number);
    const { live: siblingLive, stalled: siblingStalled } = evaluateSiblingLiveness({
      repoDir,
      hasSiblingBranch,
      openPrNumbers: allPrNumbers,
      pairState: pairInfo ? taskStateByPair.get(pairInfo.pairId) : undefined,
      side: pairInfo?.role ?? 'primary',
      nowMs: nowMs(),
      getSiblingProgress: options.getSiblingProgress ?? probeSiblingProgress,
    });
    const state = classifyChallengeState(
      item.pr.number,
      item.metadata,
      challengePairMap,
      comparisons,
      autoMerge,
      allPrNumbers,
      {
        activeJobsByPair,
        taskStateByPair,
        evalHardFailureRetryMax,
        siblingLive,
        siblingStalled,
        nowMs,
      },
    );

    if (state.kind === 'not-in-challenge') {
      // Deliberately still keyed on branch existence, not liveness. Without a
      // pairId there is no workflow state to judge the sibling from, so the
      // conservative block stays: an unpaired PR whose twin branch exists may
      // have lost its challenge metadata.
      if (hasSiblingBranch) {
        nextBlocked.push(toBlockedCandidate(item, 'challenge:pair-unresolved:branch-pair'));
        continue;
      }

      const pendingSignals = await detectPendingChallengeSignals(item, repoDir, runtimeDeps);
      if (pendingSignals.kind === 'lookup-error') {
        console.warn(
          `[tend-challenge-gate] Lookup failed for PR #${item.pr.number} (${pendingSignals.source}): ${pendingSignals.message}`,
        );
        nextBlocked.push(toBlockedCandidate(item, `challenge:pair-unresolved:lookup-error:${pendingSignals.source}`));
        continue;
      }

      if (pendingSignals.kind === 'signals') {
        nextBlocked.push(toBlockedCandidate(item, `challenge:${formatPendingSignalReason(pendingSignals.signals)}`));
        continue;
      }

      if (coolOffSeconds > 0 && item.pr.headRefName.startsWith('task/')) {
        const createdMs = Date.parse(item.pr.createdAt);
        if (!Number.isNaN(createdMs) && nowMs() - createdMs < coolOffSeconds * 1000) {
          nextBlocked.push(toBlockedCandidate(item, 'challenge:cool-off'));
          continue;
        }
      }

      nextEligible.push(item);
      continue;
    }

    if (state.kind === 'pair-unresolved') {
      nextBlocked.push(toBlockedCandidate(item, `challenge:${state.reason}`));
      continue;
    }

    if (state.kind === 'challenge-void') {
      // No winner exists to hold for review (autoMergeWinner does not apply):
      // the retired sibling's PR is closed, so this PR proceeds unchallenged.
      nextEligible.push(item);
      continue;
    }

    if (state.kind === 'winner') {
      if (state.autoMerge) {
        nextEligible.push(item);
      } else {
        nextBlocked.push(toBlockedCandidate(item, `challenge:winner-held:${state.pairId}`));
      }
      continue;
    }

    // At this point, state.kind === 'loser' and has passed eligibility checks
    nextBlocked.push(toBlockedCandidate(item, `challenge:loser:${state.pairId}`));
    if (!labelSet(item.pr).has(WM_LABELS.superseded)) {
      losers.add(item.pr.number);
      loserCleanupCandidates.push({
        loserPr: state.loserPr,
        winnerPr: state.winnerPr,
        evidenceId: state.evidenceId,
        pairId: state.pairId,
      });
    }
  }

  return { eligible: nextEligible, blocked: nextBlocked, losers: [...losers], loserCleanupCandidates };
}

function createRuntimeDeps(
  deps: ChallengeGateDeps,
  defaultBranchLookup: (branch: string, repoDir: string) => Promise<boolean>,
): ChallengeGateRuntimeDeps {
  return {
    linearSiblingLookup: deps.linearSiblingLookup ?? defaultLinearSiblingLookup,
    branchExists: async (branch, repoDir) => Boolean(await (deps.branchExists ?? defaultBranchLookup)(branch, repoDir)),
    linearCache: new Map(),
    branchCache: new Map(),
  };
}

async function defaultLinearSiblingLookup(identifierRoot: string): Promise<LinearIssueSummary[]> {
  if (!process.env.LINEAR_API_KEY) {
    return [];
  }

  return await listOpenIssuesByIdentifierPrefix(identifierRoot);
}

function labelSet(pr: ChallengeEligiblePr): Set<string> {
  return new Set(pr.labels.map((label) => label.name));
}

function toBlockedCandidate(item: ChallengeEligibleWorkItem, reason: string): ChallengeBlockedCandidate {
  return {
    number: item.pr.number,
    title: item.pr.title,
    headBranch: item.pr.headRefName,
    reason,
  };
}

function findOtherOpenPr(
  pairId: string,
  prNumber: number,
  challengePairMap: Map<number, ChallengePairInfo>,
  allPrNumbers: Set<number>,
): number | null {
  for (const [candidatePr, pair] of challengePairMap.entries()) {
    if (candidatePr !== prNumber && pair.pairId === pairId && allPrNumbers.has(candidatePr)) {
      return candidatePr;
    }
  }

  return null;
}

/**
 * HOK-3147: true when `comparison` voided the pair because exactly one arm —
 * not this PR's — was retired as an invalid challenge, and that arm's PR is
 * no longer open. Every other `invalid_challenge` record (both arms aborted,
 * this PR is the aborted arm, or the aborted PR is still open) keeps the
 * HOK-2970 hold so an operator decides.
 */
function isVoidedBySiblingRetirement(
  prNumber: number,
  pairId: string,
  comparison: StoredChallengeComparison,
  workflowRole: ChallengeRole | undefined,
  challengePairMap: Map<number, ChallengePairInfo>,
  allPrNumbers: Set<number>,
): boolean {
  if (comparison.comparisonOutcome !== 'invalid_challenge' && !comparison.invalidChallenge) {
    return false;
  }
  const abortedRole: ChallengeRole | null = comparison.terminalReason === 'primary_challenge_aborted'
    ? 'primary'
    : comparison.terminalReason === 'challenger_challenge_aborted'
      ? 'challenger'
      : null;
  if (!abortedRole) {
    return false;
  }
  const role = resolvePrRole(prNumber, comparison, workflowRole);
  if (!role || role === abortedRole) {
    return false;
  }
  const abortedPr = parsePrNumberFromUrl(abortedRole === 'primary' ? comparison.primaryPrUrl : comparison.challengerPrUrl);
  if (abortedPr !== null && allPrNumbers.has(abortedPr)) {
    return false;
  }
  return findOtherOpenPr(pairId, prNumber, challengePairMap, allPrNumbers) === null;
}

function resolvePrRole(
  prNumber: number,
  comparison: StoredChallengeComparison,
  workflowRole: ChallengeRole | undefined,
): ChallengeRole | null {
  const primaryPr = parsePrNumberFromUrl(comparison.primaryPrUrl);
  const challengerPr = parsePrNumberFromUrl(comparison.challengerPrUrl);

  if (primaryPr === prNumber) {
    return 'primary';
  }

  if (challengerPr === prNumber) {
    return 'challenger';
  }

  return workflowRole ?? null;
}

function hasRunningComparison(
  pairId: string,
  pairState: PairTaskState | undefined,
  activeJobsByPair: Map<string, MillJob[]> | undefined,
): boolean {
  const pairJobs = activeJobsByPair?.get(pairId) ?? [];
  if (pairJobs.some((job) => job.kind === 'comparison' && job.status === 'running')) {
    return true;
  }
  return pairState?.primary?.comparisonState === 'comparison_running'
    || pairState?.challenger?.comparisonState === 'comparison_running';
}

export function isUnresolvableReason(value: unknown): value is UnresolvableReason {
  return typeof value === 'string' && UNRESOLVABLE_REASON_SET.has(value);
}

/** Shared unresolvable-pair classifier used by the gate and terminal resolver. */
export function classifyPairUnresolvableState(
  pairState: PairTaskState | undefined,
  retryMax: number,
): UnresolvableReason | null {
  if (!pairState) {
    return null;
  }
  // HOK-3255: one shared escalated-eval projection predicate (failure-policy).
  // This is a gate status — the pair really is blocked — not a resolution
  // input: the resolver skips these reasons and never forfeits from them.
  const primaryExhausted = isEscalatedEvalFailure(pairState.primary, retryMax);
  const challengerExhausted = isEscalatedEvalFailure(pairState.challenger, retryMax);

  if (primaryExhausted && challengerExhausted) {
    return 'both-eval-hard-failed';
  }
  if (primaryExhausted || challengerExhausted) {
    return 'sibling-eval-hard-failed';
  }

  // A terminally aborted arm is unrecoverable without a fresh launch, so the
  // comparison it was supposed to supply will never arrive.
  const primaryAborted = Boolean(pairState.primary?.challengeAborted);
  const challengerAborted = Boolean(pairState.challenger?.challengeAborted);
  if (primaryAborted && challengerAborted) {
    return 'both-challenge-aborted';
  }
  if (primaryAborted || challengerAborted) {
    return 'sibling-challenge-aborted';
  }
  return null;
}

/**
 * Whether the paired arm is still live.
 *
 * Branch existence alone is a poor proxy. Post-review cleanup deletes a
 * completed task's local branch and worktree but leaves the remote ref, so a
 * merged, cleaned-up sibling looks identical to one still working. Treating
 * that leftover as live kept the survivor's PR at
 * `pair-unresolved:no-comparison` forever instead of reaching a terminal,
 * operator-actionable state.
 *
 * Keyed on PR numbers rather than branch names so every caller can supply the
 * same evidence. Only meaningful for a known pair, where workflow state is the
 * authority on that pair's arms.
 *
 * A tracked sibling with no PR is live only while the shared task-progress
 * primitive shows agent evidence (HOK-3101/HOK-3128) — see
 * `isNoPrSiblingStalled`. Pane or window existence never counts. When the
 * caller supplies no progress evidence (`siblingProgress` undefined), the
 * legacy "tracked without a PR is in flight" answer stands.
 */
export function isSiblingLive(input: {
  hasSiblingBranch: boolean;
  openPrNumbers: ReadonlySet<number>;
  pairState: PairTaskState | undefined;
  side: ChallengeRole;
  siblingProgress?: TaskProgress | null;
  nowMs?: number;
}): boolean {
  const { hasSiblingBranch, openPrNumbers, pairState, side } = input;

  if (!hasSiblingBranch) {
    return false;
  }

  const sibling = siblingOf(pairState, side);
  if (!sibling) {
    // Workflow state no longer tracks the sibling: it completed and was cleaned
    // up. The remote ref is a leftover, not a live arm.
    return false;
  }
  if (sibling.challengeAborted) {
    return false;
  }
  if (sibling.prNumber === null) {
    // Tracked but no PR yet: in flight only while the agent shows progress.
    return !isNoPrSiblingStalled({
      sibling,
      progress: input.siblingProgress,
      nowMs: input.nowMs ?? Date.now(),
    });
  }
  // Live only while its PR is still in play; a merged or closed one is settled.
  return openPrNumbers.has(sibling.prNumber);
}

function siblingOf(pairState: PairTaskState | undefined, side: ChallengeRole): TaskEvalState | undefined {
  return side === 'primary' ? pairState?.challenger : pairState?.primary;
}

/**
 * HOK-3128: the one stall rule for a tracked sibling that has not opened a PR.
 *
 * - `progress === undefined` means "not probed": never stalled, so callers
 *   that gather no evidence keep the legacy behaviour.
 * - A terminal task (PR merged/closed, lifecycle aborted) is stalled.
 * - A fresh working or human-owned agent state, or a blocking prompt, is not.
 * - Otherwise the last evidence is `progress.lastProgressAt` (hook, commit,
 *   worktree, status-file and transition sources — including `task.updated`),
 *   falling back to `sibling.updatedAt` when the probe failed (`null`). No
 *   evidence at all counts as stale.
 *
 * Stalled requires both the progress grace (default 30m) and the orphan grace
 * on `sibling.updatedAt`, so a freshly relaunched arm is never forfeited.
 */
export function isNoPrSiblingStalled(input: {
  sibling: TaskEvalState;
  progress: TaskProgress | null | undefined;
  nowMs: number;
  progressGraceMs?: number;
  orphanGraceMs?: number;
}): boolean {
  const { sibling, progress, nowMs } = input;
  if (progress === undefined) {
    return false;
  }
  const orphanGraceMs = input.orphanGraceMs ?? ORPHAN_PAIR_GRACE_MS;
  const pastOrphanGrace = nowMs - (sibling.updatedAt ?? 0) >= orphanGraceMs;

  if (progress?.terminal) {
    return pastOrphanGrace;
  }
  if (progress?.blockingPrompt) {
    return false;
  }
  if (progress?.agentState && LIVE_AGENT_STATES.has(progress.agentState)) {
    return false;
  }

  const progressMs = progress?.lastProgressAt ? Date.parse(progress.lastProgressAt) : Number.NaN;
  const lastEvidenceMs = Number.isFinite(progressMs)
    ? Math.max(progressMs, sibling.updatedAt ?? 0)
    : sibling.updatedAt;
  const progressGraceMs = input.progressGraceMs ?? SIBLING_PROGRESS_GRACE_MS;
  const pastProgressGrace = lastEvidenceMs === null || lastEvidenceMs === undefined
    || nowMs - lastEvidenceMs >= progressGraceMs;
  return pastProgressGrace && pastOrphanGrace;
}

/**
 * HOK-3128: probe a tracked sibling through the shared task-progress primitive.
 * Returns `null` when the probe cannot run or throws; `isNoPrSiblingStalled`
 * then falls back to the bounded `updatedAt` age rather than failing open.
 */
export function probeSiblingProgress(
  repoDir: string,
  sibling: TaskEvalState,
  now: Date,
  getProgress: typeof getTaskProgress = getTaskProgress,
): TaskProgress | null {
  try {
    const worktreeCandidate = sibling.worktree
      ?? (sibling.slug ? join(repoDir, 'worktrees', sibling.slug) : null);
    const worktree = worktreeCandidate && existsSync(worktreeCandidate) ? worktreeCandidate : undefined;
    return getProgress({
      issue: sibling.issueId,
      task: {
        ...(sibling.updatedAt !== null ? { updated: new Date(sibling.updatedAt).toISOString() } : {}),
        ...(sibling.branch ? { branch: sibling.branch } : {}),
        ...(sibling.slug ? { slug: sibling.slug } : {}),
        ...(worktree ? { worktree } : {}),
        ...(sibling.phase ? { phase: sibling.phase } : {}),
        ...(sibling.lifecycle ? { lifecycle: sibling.lifecycle } : {}),
      },
      ...(worktree ? { worktree } : {}),
      ...(sibling.phase ? { phase: sibling.phase } : {}),
      now,
    });
  } catch (error) {
    console.warn(`[tend-challenge-gate] Progress probe failed for ${sibling.issueId}: ${errorMessage(error)}`);
    return null;
  }
}

/**
 * HOK-3128: one call shared by the tend gate, ready-watchdog and the pair
 * resolver. `live` is the `isSiblingLive` answer; `stalled` is true when the
 * sibling is tracked, has no PR, is not already aborted, and has shown no
 * agent progress past the grace. Probes at most once, and only for that case.
 */
export function evaluateSiblingLiveness(input: {
  repoDir: string;
  hasSiblingBranch: boolean;
  openPrNumbers: ReadonlySet<number>;
  pairState: PairTaskState | undefined;
  side: ChallengeRole;
  nowMs: number;
  getSiblingProgress?: SiblingProgressProbe;
}): { live: boolean; stalled: boolean; sibling?: TaskEvalState } {
  const sibling = siblingOf(input.pairState, input.side);
  const probe = input.getSiblingProgress ?? probeSiblingProgress;
  const needsProbe = Boolean(
    sibling
    && input.pairState?.primary
    && input.pairState?.challenger
    && sibling.prNumber === null
    && !sibling.challengeAborted,
  );
  const siblingProgress = needsProbe && sibling
    ? probe(input.repoDir, sibling, new Date(input.nowMs))
    : undefined;
  const stalled = needsProbe && sibling
    ? isNoPrSiblingStalled({ sibling, progress: siblingProgress, nowMs: input.nowMs })
    : false;
  const live = isSiblingLive({
    hasSiblingBranch: input.hasSiblingBranch,
    openPrNumbers: input.openPrNumbers,
    pairState: input.pairState,
    side: input.side,
    siblingProgress,
    nowMs: input.nowMs,
  });
  return { live, stalled, ...(stalled && sibling ? { sibling } : {}) };
}

function isOrphanedPair(
  pairState: PairTaskState | undefined,
  otherPr: number | null,
  siblingLive: boolean,
  nowMs: (() => number) | undefined,
  orphanGraceMs: number | undefined,
): boolean {
  if (!pairState) {
    return false;
  }
  if (pairState.primary && pairState.challenger) {
    return false;
  }
  if (pairHasPendingChallengeArm(pairState)) {
    // The challenger is a deferred arm awaiting fork (HOK-2813) — absent by
    // design, not orphaned.
    return false;
  }
  if (otherPr !== null || siblingLive) {
    return false;
  }
  const loneTask = pairState.primary ?? pairState.challenger;
  if (!loneTask) {
    return false;
  }
  if (loneTask.updatedAt === null) {
    return true;
  }
  const now = nowMs?.() ?? Date.now();
  return now - loneTask.updatedAt >= (orphanGraceMs ?? ORPHAN_PAIR_GRACE_MS);
}

const CHALLENGER_SUFFIX = '-challenger';

/**
 * Returns the paired branch name for a `task/<slug>` or `task/<slug>-challenger` branch.
 * Returns null if the branch does not follow the `task/` naming convention.
 */
export function getSiblingBranch(branch: string): string | null {
  if (!branch.startsWith('task/')) return null;
  if (branch.endsWith(CHALLENGER_SUFFIX)) {
    return branch.slice(0, -CHALLENGER_SUFFIX.length);
  }
  return branch + CHALLENGER_SUFFIX;
}

/**
 * Lists all remote `task/*` branches via `git ls-remote`.
 * Returns an empty array on error so callers degrade gracefully.
 */
export function listRemoteTaskBranches(repoDir: string): string[] {
  try {
    const output = String(execShellCommand(
      `git ls-remote --heads origin ${escapeShellArg('refs/heads/task/*')}`,
      { encoding: 'utf-8', cwd: repoDir },
    ));
    return parseRemoteBranchOutput(output);
  } catch (error) {
    console.warn(`[tend-challenge-gate] Failed to list remote branches: ${errorMessage(error)}`);
    return [];
  }
}

/**
 * Parses raw `git ls-remote --heads` output into branch name strings.
 * Filters to only `task/`-prefixed names.
 */
export function parseRemoteBranchOutput(output: string): string[] {
  return output
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => {
      const ref = line.split(/\s+/).pop() ?? '';
      return ref.replace(/^refs\/heads\//, '');
    })
    .filter((name) => name.startsWith('task/'));
}

function parsePrNumberFromUrl(url: string | undefined): number | null {
  if (!url) {
    return null;
  }

  const match = /\/pull\/(\d+)(?:\/|$)/.exec(url);
  if (!match) {
    return null;
  }

  const prNumber = Number(match[1]);
  return Number.isInteger(prNumber) ? prNumber : null;
}

async function detectPendingChallengeSignals(
  item: ChallengeEligibleWorkItem,
  repoDir: string,
  deps: ChallengeGateRuntimeDeps,
): Promise<PendingSignalResult> {
  const signals: PendingSignal[] = [];
  const taskRoot = normalizeChallengeIdentifierRoot(item.metadata.task);
  if (taskRoot) {
    try {
      const siblings = await getLinearSiblings(taskRoot, item.metadata.task || null, deps);
      for (const sibling of siblings) {
        signals.push({ kind: 'linear-sibling', value: sibling.identifier });
      }
    } catch (error) {
      return { kind: 'lookup-error', source: 'linear', message: errorMessage(error) };
    }
  } else if (item.metadata.task) {
    console.warn(`[tend-challenge-gate] Skipping Linear sibling lookup for invalid task id "${item.metadata.task}"`);
  }

  const twinBranch = deriveTwinBranch(item.pr.headRefName);
  if (twinBranch) {
    try {
      const exists = await getBranchExistence(twinBranch, repoDir, deps);
      if (exists) {
        signals.push({ kind: 'branch-twin', value: twinBranch });
      }
    } catch (error) {
      return { kind: 'lookup-error', source: 'branch', message: errorMessage(error) };
    }
  }

  return signals.length > 0 ? { kind: 'signals', signals } : { kind: 'none' };
}

async function getLinearSiblings(
  identifierRoot: string,
  currentIdentifier: string | null,
  deps: ChallengeGateRuntimeDeps,
): Promise<LinearIssueSummary[]> {
  let lookup = deps.linearCache.get(identifierRoot);
  if (!lookup) {
    lookup = deps.linearSiblingLookup(identifierRoot);
    deps.linearCache.set(identifierRoot, lookup);
  }

  const siblings = await lookup;
  return siblings.filter((issue) => issue.identifier !== currentIdentifier);
}

async function getBranchExistence(
  branch: string,
  repoDir: string,
  deps: ChallengeGateRuntimeDeps,
): Promise<boolean> {
  const cacheKey = `${repoDir}\u0000${branch}`;
  let lookup = deps.branchCache.get(cacheKey);
  if (!lookup) {
    lookup = deps.branchExists(branch, repoDir);
    deps.branchCache.set(cacheKey, lookup);
  }

  return await lookup;
}

function normalizeChallengeIdentifierRoot(identifier: string | undefined): string | null {
  return parseTaskId(identifier)?.linearId ?? null;
}

function deriveTwinBranch(headBranch: string): string | null {
  if (!headBranch.startsWith('task/')) {
    return null;
  }

  const slug = headBranch.slice('task/'.length);
  if (!slug || !BRANCH_NAME_PATTERN.test(headBranch)) {
    return null;
  }

  return slug.endsWith('-challenger')
    ? `task/${slug.slice(0, -'-challenger'.length)}`
    : `task/${slug}-challenger`;
}

function formatPendingSignalReason(signals: PendingSignal[]): string {
  return `pair-unresolved:${signals.map((signal) => `${signal.kind}:${signal.value}`).join('+')}`;
}
