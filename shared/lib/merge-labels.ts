/**
 * Merge label reconciler (HOK-3181)
 *
 * wm:ready / wm:blocked are a render of task state. This module derives the
 * correct label every tick and reconciles it with the GitHub label, never
 * trusting the latched label.
 *
 * See docs/invariants/merge-labels.md for the full invariant.
 */

import { readStageResult } from './stage-result.ts';
import {
  handoffStateIsPublished,
  readReadyTendHandoff,
  type ReadyTendState,
} from './ready-tend-handoff.ts';
import { probePrLiveState, type PrLiveState } from './pr-live-state.ts';
import {
  holdsMergeLaneLock,
  setMergeLabel,
  type MergeLabel,
} from './pr-state-labels.ts';
import { parseTaskId } from './task-identity.ts';
import {
  readTendAttemptFact,
  resolveIntegrationBaseSha,
  tendAttemptBlockReason,
  tendAttemptFactHolds,
  type TendAttemptPhase,
} from './tend-attempt-fact.ts';
import { readMarker } from './transient-marker.ts';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readWorkflowState, type WorkflowState } from './workflow-state.ts';
import { resolvePrTask } from './pr-task-resolver.ts';
import { appendObserverFinding } from './observer-findings.ts';
import { getIntegrationConfig } from './config.ts';
import { decideBehindBase, describeBaseCheck, isMergeReadyHead, type BehindBaseDecision } from './promotion-controller.ts';

export { resolveIntegrationBaseSha };

export interface MergeLabelTaskView {
  prNumber: number;
  headSha: string;
  phase: string; // 'planning' | 'coding' | 'review' | 'ready' | 'merged' | …
  challengeRole?: 'primary' | 'challenger';
  linearIssueId?: string;
  featureDir: string;
}

export interface MergeLabelLiveState {
  prHeadSha: string;
  mergeable: 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN';
  mergeStateStatus: string; // 'CLEAN' | 'BLOCKED' | 'DIRTY' | …
  statusCheckRollup: readonly { name: string; conclusion: string; status: string }[];
  readyAtHead?: {
    verdict: 'ready' | 'not-ready' | 'running' | 'errored';
    sha: string;
  };
  handoffAtHead?: {
    state: ReadyTendState;
    headSha: string;
    prNumber: number;
  };
  /**
   * Integration branch tip this pass (HOK-3316). Keys the tend-attempt fact:
   * a fact recorded against another base no longer holds.
   */
  integrationBaseSha?: string;
  /**
   * The one behind-base decision (HOK-3796) for `prHeadSha` against the
   * integration branch. `undefined` only when the branch could not be
   * resolved; `deriveMergeLabel` treats that the same as `unknown`.
   */
  baseCheck?: BehindBaseDecision;
  /**
   * Tend's recorded merge-attempt failure (`.tend-attempt-result.json`,
   * HOK-3316). Tend's own rebase / checks / merge verdict, which GitHub's
   * 3-way `mergeable` cannot see.
   */
  tendAttempt?: {
    phase: TendAttemptPhase;
    headSha: string;
    baseSha: string;
  };
  /**
   * Cross-PR revert guard verdict (`.cross-pr-guard-result.json`, the
   * HOK-3206 tracked job), for the head it diffed.
   */
  crossPrGuard?: {
    status: 'pass' | 'blocked' | 'tool-error';
    headSha: string;
  };
}

export type MergeLabelDecision =
  | { label: 'wm:ready' }
  | { label: 'wm:blocked'; reason: string }
  | { label: null; reason?: string };

/**
 * Pure function to derive the correct merge label for a PR.
 *
 * Rules (exhaustive, ordered - first match wins):
 * 0. Recorded facts about the live PR head (HOK-3316):
 *    a. tend's merge attempt failed at this head and integration base
 *       → wm:blocked `tend-<phase>-failed`
 *    b. the cross-PR revert guard blocked this head → wm:blocked `cross-pr-guard`
 *    Both are keyed on the live PR head, not the task head, so they hold
 *    across a tend push (checks failing on the rebased head) and lapse as
 *    soon as the PR head (or, for tend, the base) moves.
 * 1. Live PR head ≠ task head → null (not stable)
 * 2. Live PR head ≠ readyAtHead.sha → null (Ready evidence for different head)
 * 3. Ready verdict is errored/not-ready → wm:blocked
 * 4. Ready verdict is running or missing → null (not yet decided)
 * 5. Ready verdict is ready but CI failing/conflict/dirty → wm:blocked
 * 6. Ready verdict is ready but checks still pending → null (not stable)
 * 6b. Head does not (yet, or verifiably) contain its base (HOK-3796) → null
 *     (not stable). Never wm:blocked: the behind-base sweep refreshes it and
 *     a new Ready run at the refreshed head re-evaluates from Rule 1.
 * 7. Ready verdict is ready, all green, handoff exists, head contains base → wm:ready
 * 8. Fallthrough → null
 */
export function deriveMergeLabel(
  task: MergeLabelTaskView,
  pr: { number: number; labels: readonly string[]; headSha: string },
  liveState: MergeLabelLiveState,
): MergeLabelDecision {
  // Rule 0a: tend's own merge attempt is an input, never reversed by GitHub's
  // 3-way mergeability (HOK-3316: tend's per-commit rebase conflicted while
  // GitHub reported MERGEABLE, and the two flipped the label every poll).
  if (liveState.tendAttempt && tendAttemptFactHolds(liveState.tendAttempt, liveState)) {
    return { label: 'wm:blocked', reason: tendAttemptBlockReason(liveState.tendAttempt.phase) };
  }

  // Rule 0b: the cross-PR revert guard's verdict for this head.
  if (liveState.crossPrGuard?.status === 'blocked' && liveState.crossPrGuard.headSha === liveState.prHeadSha) {
    return { label: 'wm:blocked', reason: 'cross-pr-guard' };
  }

  // Rule 1: Live PR head ≠ task head → not stable
  if (liveState.prHeadSha !== task.headSha) {
    return { label: null, reason: 'head-mismatch' };
  }

  // Rule 2: Live PR head ≠ readyAtHead.sha → Ready evidence for different head
  if (liveState.readyAtHead && liveState.readyAtHead.sha !== liveState.prHeadSha) {
    return { label: null, reason: 'ready-evidence-stale' };
  }

  // Rule 3: Ready verdict is errored or not-ready → blocked
  if (liveState.readyAtHead?.verdict === 'errored') {
    return { label: 'wm:blocked', reason: 'ready-errored' };
  }
  if (liveState.readyAtHead?.verdict === 'not-ready') {
    return { label: 'wm:blocked', reason: 'ready-not-ready' };
  }

  // Rule 4: Ready verdict is running or missing → not yet decided
  if (!liveState.readyAtHead || liveState.readyAtHead.verdict === 'running') {
    return { label: null, reason: 'ready-pending' };
  }

  // At this point, Ready verdict must be 'ready'
  if (liveState.readyAtHead.verdict !== 'ready') {
    return { label: null, reason: 'ready-unknown' };
  }

  // Rule 5: Ready is ready, but merge state or CI is blocked
  if (liveState.mergeStateStatus === 'BLOCKED') {
    return { label: 'wm:blocked', reason: 'merge-state-blocked' };
  }
  if (liveState.mergeStateStatus === 'DIRTY') {
    return { label: 'wm:blocked', reason: 'merge-state-dirty' };
  }
  if (liveState.mergeStateStatus === 'UNKNOWN') {
    return { label: 'wm:blocked', reason: 'merge-state-unknown' };
  }

  if (liveState.mergeable === 'CONFLICTING') {
    return { label: 'wm:blocked', reason: 'merge-conflict' };
  }
  if (liveState.mergeable === 'UNKNOWN') {
    return { label: 'wm:blocked', reason: 'mergeable-unknown' };
  }

  // Check for failing or cancelled checks
  const hasFailingChecks = liveState.statusCheckRollup.some(
    (check) =>
      check.conclusion === 'FAILURE' ||
      check.conclusion === 'CANCELLED' ||
      check.conclusion === 'TIMED_OUT',
  );
  if (hasFailingChecks) {
    return { label: 'wm:blocked', reason: 'ci-failing' };
  }

  // Rule 6: Ready is ready, all green, but checks still pending
  const hasPendingChecks = liveState.statusCheckRollup.some(
    (check) => check.status !== 'COMPLETED',
  );
  if (hasPendingChecks) {
    return { label: null, reason: 'checks-pending' };
  }

  // Rule 6b: GitHub's `mergeable: MERGEABLE` means "no conflicts", not
  // "contains the base" (HOK-3796 incident #2021: green, MERGEABLE, behind by
  // one commit, parked in needs-user, never refreshed). The one behind-base
  // decision gates the label the same way it gates every other merge-ready
  // report: no `wm:ready` without `isMergeReadyHead` true at the current
  // head. Not wm:blocked — the per-pass sweep (behind-base-sweep.ts) refreshes
  // a behind PR on its own, and a new Ready run at the refreshed head restarts
  // this derivation from Rule 1.
  if (!isMergeReadyHead(liveState.baseCheck, liveState.prHeadSha)) {
    // `describeBaseCheck` renders the same decision other merge-ready
    // reports show (plan §Merge-ready gating); reuse its wording as the reason.
    return { label: null, reason: describeBaseCheck(liveState.baseCheck, liveState.prHeadSha).replace(/ /g, '-') };
  }

  // Rule 7: Ready is ready, all checks pass, mergeable, head contains base,
  // and the handoff is published at this head. HOK-3450: the state test is
  // the handoff module's, the same one Tend's claim uses — a `checked`
  // record (publish did not land) earns no label, so the label never
  // promises a claim Tend refuses.
  if (
    liveState.mergeable === 'MERGEABLE' &&
    liveState.handoffAtHead &&
    liveState.handoffAtHead.headSha === liveState.prHeadSha &&
    handoffStateIsPublished(liveState.handoffAtHead.state)
  ) {
    return { label: 'wm:ready' };
  }

  // Rule 8: Fallthrough
  return { label: null, reason: 'no-handoff' };
}

/**
 * Dependencies for the merge label reconciler. Injected to keep the reconciler
 * testable and pure.
 */
export interface ReconcileMergeLabelsDeps {
  readTaskView(prNumber: number): Promise<MergeLabelTaskView | null>;
  probeLiveState(prNumber: number): Promise<MergeLabelLiveState>;
  /**
   * Render the decision. The only writer is `setMergeLabel`, which changes
   * only `wm:ready` / `wm:blocked` (HOK-3449).
   */
  writeMergeLabel(prNumber: number, label: MergeLabel | null, reason?: string): Promise<void>;
  logger: {
    info(msg: string, meta?: unknown): void;
    warn(msg: string, meta?: unknown): void;
  };
}

/**
 * Reconciles the merge label for a single PR. Derives the correct label from
 * task state, compares with current labels, and applies the difference.
 *
 * Returns an object with the decision and the updated label set.
 */
export async function reconcileMergeLabelsForPr(
  pr: { number: number; labels: readonly string[]; headSha: string },
  deps: ReconcileMergeLabelsDeps,
): Promise<{ decision: MergeLabelDecision | null; updatedLabels: string[]; noTaskView?: boolean }> {
  const task = await deps.readTaskView(pr.number);
  if (!task) {
    // PR is not a wavemill PR or task view not available - fail loudly
    deps.logger.warn(`[merge-label] no task view for #${pr.number}`);
    return { decision: { label: null, reason: 'no-task-view' }, updatedLabels: [...pr.labels], noTaskView: true };
  }

  const liveState = await deps.probeLiveState(pr.number);
  const decision = deriveMergeLabel(task, pr, liveState);
  const decisionReason = 'reason' in decision ? decision.reason : undefined;

  // HOK-3449: the merge lane is tend's. While it holds `wm:merging` the
  // reconciler makes no write at all — not ready, not blocked, not a clear.
  // The decision is still returned so tend can surface its reason; a stale
  // lock stays tend's reclaim path (`setWavemillReady` / reclaim-stale-merging).
  if (holdsMergeLaneLock(pr.labels)) {
    deps.logger.info('Merge label held (wm:merging lane lock)', {
      pr: pr.number,
      decision: decision.label ?? 'none',
      reason: decisionReason,
    });
    return { decision, updatedLabels: [...pr.labels] };
  }

  const currentLabels = new Set(pr.labels);
  const hasReady = currentLabels.has('wm:ready');
  const hasBlocked = currentLabels.has('wm:blocked');

  // Compute updated labels after reconciliation
  let updatedLabels = [...pr.labels];

  // Determine what needs to change
  if (decision.label === 'wm:ready') {
    if (hasReady && !hasBlocked) {
      // Already correct, no-op
      return { decision, updatedLabels };
    }
    deps.logger.info('Reconciling merge label to wm:ready', {
      pr: pr.number,
      before: hasBlocked ? 'wm:blocked' : hasReady ? 'wm:ready' : 'none',
      after: 'wm:ready',
    });
    await deps.writeMergeLabel(pr.number, 'wm:ready');
    // Update in-memory labels
    updatedLabels = updatedLabels.filter(l => l !== 'wm:blocked');
    if (!hasReady) {
      updatedLabels.push('wm:ready');
    }
    return { decision, updatedLabels };
  }

  if (decision.label === 'wm:blocked') {
    if (hasBlocked && !hasReady) {
      // Already correct, no-op
      return { decision, updatedLabels };
    }
    deps.logger.info('Reconciling merge label to wm:blocked', {
      pr: pr.number,
      before: hasReady ? 'wm:ready' : hasBlocked ? 'wm:blocked' : 'none',
      after: 'wm:blocked',
      reason: decision.reason,
    });
    await deps.writeMergeLabel(pr.number, 'wm:blocked', decision.reason);
    // Update in-memory labels
    updatedLabels = updatedLabels.filter(l => l !== 'wm:ready');
    if (!hasBlocked) {
      updatedLabels.push('wm:blocked');
    }
    return { decision, updatedLabels };
  }

  // decision.label === null
  if (hasReady || hasBlocked) {
    deps.logger.info('Clearing merge label (not stable)', {
      pr: pr.number,
      before: hasReady ? 'wm:ready' : 'wm:blocked',
      after: 'none',
      reason: decision.reason,
    });
    // HOK-3449: clear only wm:ready / wm:blocked. `wavemill`, operator labels
    // and lane labels are not a merge decision's to change.
    await deps.writeMergeLabel(pr.number, null, decision.reason);
    // Update in-memory labels
    updatedLabels = updatedLabels.filter(l => l !== 'wm:ready' && l !== 'wm:blocked');
  } else {
    // HOK-3242: always log the no-label reason so a reader can see which
    // null branch (`head-mismatch`, `ready-evidence-stale`, `ready-pending`,
    // `ready-unknown`, `checks-pending`, `no-handoff`) kept `wm:ready` off.
    deps.logger.info('Merge label unchanged (not stable)', {
      pr: pr.number,
      labels: [...pr.labels],
      reason: decision.reason,
    });
  }

  return { decision, updatedLabels };
}

/**
 * Build task view from workflow state for a given PR number.
 * Returns null if the PR is not tracked in workflow state.
 *
 * Task records carry `pr` (string), `slug`, `worktree` (abs path) — see
 * `TaskRecord`. No writer sets `prNumber`, `headSha` or `featureDir`
 * (HOK-3181 read them and never matched a task, HOK-3212), so the view
 * derives them here.
 *
 * @internal Exported for testing only
 */
export function findTaskInState(
  prNumber: number,
  state: WorkflowState,
  repoDir: string,
): MergeLabelTaskView | null {
  // HOK-3242: route the PR → task lookup through the shared resolver so
  // every miss (empty state, no row with that PR, worktree/slug blank, no
  // feature dir) emits one structured warn line. The resolver returns the
  // task row + featureDir; local derivations below layer `headSha` and
  // `challengeRole` on top.
  const { location } = resolvePrTask(prNumber, state, {
    site: 'merge-label.findTaskInState',
  });
  if (!location) {
    return null;
  }

  // Derive challengeRole from taskId using parseTaskId
  const parsed = parseTaskId(location.taskId);
  const challengeRole = parsed ? parsed.role : undefined;

  // Derive headSha from the Ready artifact; empty when it is unavailable.
  let headSha = '';
  const readyResultPath = join(location.featureDir, '.ready-result.json');
  try {
    const readyResultContent = readFileSync(readyResultPath, 'utf-8');
    const readyResult = JSON.parse(readyResultContent) as { artifacts?: { readyHeadSha?: string } };
    if (readyResult.artifacts?.readyHeadSha) {
      headSha = readyResult.artifacts.readyHeadSha;
    }
  } catch (err) {
    // ENOENT is the expected "no Ready result yet" case; a parse/other
    // error is the HOK-3242 case we want visible so a malformed artifact
    // never silently reduces to an empty headSha.
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.warn(
        `[merge-label] evidence-read-failed site=findTaskInState path=${readyResultPath} error=${String(err)}`,
      );
    }
  }

  return {
    prNumber,
    headSha,
    phase: typeof location.task.phase === 'string' ? location.task.phase : 'unknown',
    challengeRole,
    linearIssueId: typeof location.task.linearIssueId === 'string' ? location.task.linearIssueId : undefined,
    featureDir: location.featureDir,
  };
}

export async function buildTaskView(
  prNumber: number,
  repoDir: string,
): Promise<MergeLabelTaskView | null> {
  const state = readWorkflowState(join(repoDir, '.wavemill', 'workflow-state.json'));
  return state ? findTaskInState(prNumber, state, repoDir) : null;
}

/**
 * Build complete live state for a PR, including GitHub state, Ready result, and handoff.
 * The prHeadSha comes from the PR object passed by the caller.
 */
export async function buildMergeLabelLiveState(
  prNumber: number,
  prHeadSha: string,
  featureDir: string | undefined,
  repoDir: string,
  integrationBaseSha: string | undefined = resolveIntegrationBaseSha(repoDir),
  integrationBranch?: string,
): Promise<MergeLabelLiveState | null> {
  const prLiveState = await probePrLiveState(prNumber, repoDir);
  if (!prLiveState.available) {
    return null;
  }

  // HOK-3796: the one behind-base decision, keyed on the live PR head. The
  // caller already fetched the integration branch this pass (the same
  // precondition `integrationBaseSha` above relies on), so this never fetches.
  let baseCheck: BehindBaseDecision | undefined;
  const baseRef = integrationBranch ?? resolveIntegrationBranchName(repoDir);
  if (baseRef && prHeadSha) {
    try {
      baseCheck = await decideBehindBase({ repoDir, headSha: prHeadSha, baseRef, skipFetch: true });
    } catch {
      baseCheck = undefined;
    }
  }

  return {
    prHeadSha,
    mergeable: (prLiveState.mergeable?.toUpperCase() as 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN') ?? 'UNKNOWN',
    mergeStateStatus: prLiveState.mergeStateStatus ?? 'UNKNOWN',
    statusCheckRollup: prLiveState.statusCheckRollup ?? [],
    ...(integrationBaseSha ? { integrationBaseSha } : {}),
    ...(baseCheck ? { baseCheck } : {}),
    ...(featureDir ? await readMergeLabelEvidence(featureDir) : {}),
  };
}

/** The configured integration branch name, or undefined on a config read failure. */
function resolveIntegrationBranchName(repoDir: string): string | undefined {
  try {
    return getIntegrationConfig(repoDir).integrationBranch;
  } catch {
    return undefined;
  }
}

/**
 * Read the task-side evidence the label is derived from: the Ready stage
 * result (verdict + the head it was computed at), the Ready→tend handoff, and
 * the recorded merge-blocking facts (tend's last merge attempt, the cross-PR
 * revert guard verdict).
 */
export async function readMergeLabelEvidence(
  featureDir: string,
): Promise<Pick<MergeLabelLiveState, 'readyAtHead' | 'handoffAtHead' | 'tendAttempt' | 'crossPrGuard'>> {
  let readyAtHead: MergeLabelLiveState['readyAtHead'] | undefined;
  let handoffAtHead: MergeLabelLiveState['handoffAtHead'] | undefined;

  try {
    const readyResult = await readStageResult({ featureDir, stage: 'ready' });
    if (readyResult) {
      const artifacts = readyResult.artifacts?.type === 'ready' ? readyResult.artifacts : undefined;
      let verdict: 'ready' | 'not-ready' | 'running' | 'errored';
      if (readyResult.status === 'running') {
        verdict = 'running';
      } else if (artifacts?.verdict === 'pass') {
        verdict = 'ready';
      } else if (artifacts?.verdict === 'fail') {
        verdict = 'not-ready';
      } else {
        // status completed/failed with no verdict, or other states
        verdict = 'errored';
      }
      readyAtHead = { verdict, sha: artifacts?.readyHeadSha ?? '' };
    }
  } catch (err) {
    // readStageResult already stderr-logs its own first-level failures and
    // returns null on them, so a throw past it is a post-parse exception
    // (e.g. derivation threw on a surprising artifact shape). Surface those.
    console.warn(
      `[merge-label] evidence-read-failed site=readMergeLabelEvidence.ready featureDir=${featureDir} error=${String(err)}`,
    );
  }

  try {
    const handoffRecord = readReadyTendHandoff(featureDir);
    if (handoffRecord) {
      handoffAtHead = {
        state: handoffRecord.state,
        headSha: handoffRecord.headSha,
        prNumber: handoffRecord.prNumber,
      };
    }
  } catch (err) {
    // readReadyTendHandoff already returns null on malformed/missing files;
    // a throw past it is unexpected. Surface rather than swallow.
    console.warn(
      `[merge-label] evidence-read-failed site=readMergeLabelEvidence.handoff featureDir=${featureDir} error=${String(err)}`,
    );
  }

  const fact = readTendAttemptFact(featureDir);
  const tendAttempt = fact ? { phase: fact.phase, headSha: fact.headSha, baseSha: fact.baseSha } : undefined;

  return {
    readyAtHead,
    handoffAtHead,
    ...(tendAttempt ? { tendAttempt } : {}),
    ...readCrossPrGuardEvidence(featureDir),
  };
}

/**
 * The cross-PR revert guard verdict recorded by the monitor's tracked job
 * (`.cross-pr-guard-result.json`, HOK-3206): exit 0 = pass, 1 = unacknowledged
 * reverts, anything else = tool error. Absent/malformed → no evidence.
 */
function readCrossPrGuardEvidence(featureDir: string): Pick<MergeLabelLiveState, 'crossPrGuard'> {
  try {
    const status = readMarker({ path: join(featureDir, '.cross-pr-guard-result.json'), kind: 'cross-pr-guard' });
    if (status.status !== 'present' || !status.payload.headSha) {
      return {};
    }
    const rc = status.payload.detail?.rc;
    return {
      crossPrGuard: {
        status: rc === 0 ? 'pass' : rc === 1 ? 'blocked' : 'tool-error',
        headSha: status.payload.headSha,
      },
    };
  } catch (err) {
    console.warn(
      `[merge-label] evidence-read-failed site=readMergeLabelEvidence.crossPrGuard featureDir=${featureDir} error=${String(err)}`,
    );
    return {};
  }
}

/**
 * Create default dependencies for the reconciler using real implementations.
 * The prHeadShaByNumber map is passed from the caller (tend-controller) since
 * we need the live GitHub head, not just what's in workflow state.
 */
export function createDefaultReconcilerDeps(
  repoDir: string,
  prHeadShaByNumber: Map<number, string>,
  workflowState: WorkflowState,
  integrationBaseSha?: string,
  integrationBranch?: string,
): ReconcileMergeLabelsDeps {
  return {
    readTaskView: async (prNumber) => findTaskInState(prNumber, workflowState, repoDir),
    probeLiveState: async (prNumber) => {
      const task = findTaskInState(prNumber, workflowState, repoDir);
      const prHeadSha = prHeadShaByNumber.get(prNumber);
      if (!task || !prHeadSha) {
        return {
          prHeadSha: prHeadSha ?? '',
          mergeable: 'UNKNOWN',
          mergeStateStatus: 'UNKNOWN',
          statusCheckRollup: [],
        };
      }
      const liveState = await buildMergeLabelLiveState(prNumber, prHeadSha, task.featureDir, repoDir, integrationBaseSha, integrationBranch);
      if (liveState) {
        return liveState;
      }
      // GitHub probe unavailable: Ready evidence is withheld (it is only
      // judged against live GitHub truth), but the recorded merge-blocking
      // facts are keyed on the PR head alone and still hold (HOK-3316) — a
      // gh hiccup must not drop a tend-attempt block for a single poll.
      const { tendAttempt, crossPrGuard } = await readMergeLabelEvidence(task.featureDir);
      return {
        prHeadSha,
        mergeable: 'UNKNOWN',
        mergeStateStatus: 'UNKNOWN',
        statusCheckRollup: [],
        ...(integrationBaseSha ? { integrationBaseSha } : {}),
        ...(tendAttempt ? { tendAttempt } : {}),
        ...(crossPrGuard ? { crossPrGuard } : {}),
      };
    },
    writeMergeLabel: async (prNumber, label) => {
      const result = setMergeLabel(prNumber, label, { markerRoot: repoDir });
      if (result.skipped === 'merge-lane-lock') {
        // The lock was acquired between the reconciler's listing and this
        // write; the decision is re-derived next tick.
        console.warn('Merge label write skipped (wm:merging lane lock)', { pr: prNumber });
      }
    },
    logger: {
      info: (msg, meta) => console.log(msg, meta ? JSON.stringify(meta) : ''),
      warn: (msg, meta) => console.warn(msg, meta ? JSON.stringify(meta) : ''),
    },
  };
}

/**
 * Report returned by {@link reconcileMergeLabels} so decision-level callers
 * (tend `getInitialBlockReason`) can thread the reconciler's per-PR reason
 * into their own output instead of the generic `ready-failed:not-ready`
 * (HOK-3242).
 */
export interface ReconcileReport {
  decisionByPr: Map<number, MergeLabelDecision>;
  noTaskViewPrs: number[];
}

/**
 * Reconcile labels for all wavemill PRs. Called once per tend tick.
 * Updates the PR objects in-place with reconciled labels and returns the
 * per-PR decision so the caller can surface the specific no-label reason.
 */
export async function reconcileMergeLabels(
  prs: Array<{ number: number; labels: string[]; headSha: string }>,
  repoDir: string,
  options: { integrationBranch?: string } = {},
): Promise<ReconcileReport> {
  const prHeadShaByNumber = new Map(prs.map(pr => [pr.number, pr.headSha]));
  // One integration tip for the whole pass (HOK-3316): keys tend-attempt facts.
  const integrationBaseSha = resolveIntegrationBaseSha(repoDir, options.integrationBranch);

  // Read workflow state once for all PRs
  const stateFile = join(repoDir, '.wavemill', 'workflow-state.json');
  const workflowState = readWorkflowState(stateFile);
  if (!workflowState) {
    console.warn('Failed to read workflow state', { stateFile });
  }

  const deps = createDefaultReconcilerDeps(repoDir, prHeadShaByNumber, workflowState ?? {}, integrationBaseSha, options.integrationBranch);
  const decisionByPr = new Map<number, MergeLabelDecision>();
  const noTaskViewPrs: number[] = [];

  for (const pr of prs) {
    try {
      const result = await reconcileMergeLabelsForPr(pr, deps);
      // Update PR labels in-place so downstream code sees reconciled truth
      pr.labels = result.updatedLabels;

      if (result.decision) {
        decisionByPr.set(pr.number, result.decision);
      }

      // Track PRs with no task view
      if (result.noTaskView) {
        noTaskViewPrs.push(pr.number);
      }

    } catch (error) {
      deps.logger.warn(`Failed to reconcile labels for PR ${pr.number}`, { error: String(error) });
    }
  }

  // Emit aggregated warning for PRs with no task view
  if (noTaskViewPrs.length > 0) {
    const prList = noTaskViewPrs.map(n => `#${n}`).join(', ');
    deps.logger.warn(`[merge-label] no task view for PRs: ${prList}`);
    // HOK-3241: also route an aggregate observer finding so the condition is
    // visible after one pass instead of only in the tend log. `appendObserverFinding`
    // is capability-gated and best-effort; this never blocks reconciliation.
    appendObserverFinding(repoDir, {
      subsystem: 'merge-label-reconciler',
      title: `Merge label reconciler found no task view for ${noTaskViewPrs.length} PR(s)`,
      body: `Reconciler could not match a workflow task to PRs: ${prList}. `
        + 'These PRs will not transition wm:ready / wm:blocked until the task view is restored. '
        + 'Inspect workflow state and the PR→task mapping; `findTaskInState` matches by `task.pr`.',
      severity: 'medium',
      context: {
        subsystem: 'merge-label-reconciler',
        prNumbers: noTaskViewPrs,
        prCount: noTaskViewPrs.length,
      },
    });
  }

  return { decisionByPr, noTaskViewPrs };
}
