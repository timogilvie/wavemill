/**
 * HOK-3386 — the one stage-agent in-flight/settled decision.
 *
 * Before this module, "is this stage's agent still working, or has it settled
 * without a result?" was answered differently per stage (coding:
 * `coding_stage_owner_lost` / `coding_stage_stalled`; Ready remediation:
 * `evaluateReadyRemediationDisposition`; planning and review: nothing). The
 * 2026-11-02 incident (three Codex review stages that stopped 1.5–2h without
 * the mill noticing) proved the gap: a running `.review-result.json` is a
 * fact about the launch, not liveness.
 *
 * This module generalises the Ready disposition into a decision every agent
 * stage reads:
 *
 *   - {@link readStageAgentLaunch} resolves launch identity from the
 *     per-stage `session-ownership` row (HOK-3328) through the one canonical
 *     latest-launch selector over lossless history (HOK-3447). Ready wraps
 *     this to layer the conflict-remediation marker's `launchHead` on top.
 *   - {@link decideStageAgentDisposition} is pure. Liveness comes only from
 *     the shared task-progress primitive (HOK-3101), including the HOK-3386
 *     owned-session transcript source.
 *
 * The decision is in-flight when the agent is still working (hook, owned
 * transcript, native stream, blocking prompt, background work, operator
 * approval wait); settled when the agent's own idle/error record has landed,
 * when the process exited, when the stall threshold has elapsed, or when a
 * recognised blocking prompt is present (the caller escalates once, it never
 * holds). `inactive` means no stage is running; `advanced` means the launch
 * head is behind the current head (CI-remediation case).
 *
 * `evidenceConfidence` is the HOK-3277 input: `high` for a direct observation
 * (agent record / owned-session idle / process exit / stalled), `low` for a
 * legitimate wait (approval, background work, blocking prompt), `unknown`
 * when the probe did not run or no stage launched.
 *
 * Enforced by `tools/check-ready-remediation-disposition.ts` (extended, not
 * replaced). Ready remediation decides here too: the Ready module
 * performs Ready's launch-identity read (sub-stage and launch head) and maps
 * the result onto Ready's actions.
 *
 * @module stage-agent-disposition
 */

import { basename, join } from 'node:path';
import { statSync } from 'node:fs';
import { acceptCodingCompletion } from './native-agent/completion-normalizer.ts';
import { createStateDirRetry } from './bounded-retry.ts';
import { projectTaskAttemptRef } from './attempt-identity.ts';
import { readLatestStageLaunch, type OwnershipKind, type OwnershipStage } from './session-ownership.ts';
import type { TaskAttemptRef } from './sdk-task-cost/contract.ts';
import { resolveTaskArtifact } from './task-artifact-lookup.ts';
import {
  getTaskProgress,
  type AgentExitedSource,
  type BlockingPrompt,
  type HookState,
  type StageAgentStage,
  type TaskProgress,
  type TransitionInput,
} from './task-progress.ts';
import { getResultFilePath, readStageResultSync, updateStageResult, readStageResult, type StageName, type StageResult } from './stage-result.ts';
import type { TaskRecord } from './workflow-state.ts';
import { readMarker, writeMarker } from './transient-marker.ts';
import { isPendingSessionRef } from './session-ownership.ts';

export type { StageAgentStage };

export type ReadyRemediationKind = 'ci' | 'conflict';
export type ReadyRemediationStage = 'ready-remediation' | 'conflict-resolution';
export interface ReadyRemediationLaunch { remediation: ReadyRemediationKind; stage: ReadyRemediationStage; launchHead: string; handedOffHead: string | null; attemptRef: TaskAttemptRef | null }
export interface ReadyRemediationDisposition {
  kind: StageAgentDispositionKind;
  reason: string;
  remediation: ReadyRemediationKind | null;
  launchHead: string | null;
  currentHead: string | null;
  launchedAt: string | null;
  /** The recognised prompt holding the agent, for the recovery controller. */
  blockingPrompt?: BlockingPrompt | null;
}
export type ReadyRemediationProgress = StageAgentProgress;
const readyRemediationBucket = createStateDirRetry('ready-remediation', { maxAttempts: 1 });
const REMEDIATION_STAGE = { ci: 'ready-remediation', conflict: 'conflict-resolution' } as const;
function nonEmpty(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}
function projectedAttemptRef(value: unknown): TaskAttemptRef | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const taskId = nonEmpty(record.task_id);
  const sdkRunId = nonEmpty(record.run_id);
  const stageAttemptId = nonEmpty(record.stage_attempt_id);
  if (!taskId || !sdkRunId || !stageAttemptId) return null;
  try { return projectTaskAttemptRef({ taskId, sdkRunId, stageAttemptId }); } catch { return null; }
}
function remediationKind(result: Pick<StageResult, 'artifacts'> | null): ReadyRemediationKind {
  return (result?.artifacts as { mergeConflict?: unknown } | undefined)?.mergeConflict === 'CONFLICTED' ? 'conflict' : 'ci';
}
export function readReadyRemediationLaunch(stateDir: string, result: Pick<StageResult, 'status' | 'startedAt' | 'artifacts'> | null): ReadyRemediationLaunch | null {
  if (result?.status !== 'running') return null;
  const remediation = remediationKind(result);
  let launchHead: string | null = null;
  let handedOffHead: string | null = null;
  let attemptRef: TaskAttemptRef | null = null;
  if (remediation === 'conflict') {
    const marker = readMarker({ path: join(stateDir, '.conflict-remediation.json'), kind: 'conflict-remediation' });
    if (marker.status === 'present') {
      launchHead = nonEmpty(marker.payload.detail?.launchHead) ?? nonEmpty(marker.payload.headSha);
      handedOffHead = nonEmpty(marker.payload.detail?.handedOffHead);
      attemptRef = projectedAttemptRef(marker.payload.detail?.attemptRef);
    }
  } else {
    // The retry key is now the Ready input identity (run, base, failed checks),
    // not a git head. Keep liveness/head movement tied to the launch fact
    // recorded in the running Ready result; the bucket fallback reads legacy
    // launch records written before that artifact field existed.
    launchHead = nonEmpty((result?.artifacts as { remediationLaunchHead?: unknown } | undefined)?.remediationLaunchHead);
    if (!launchHead) {
      try { launchHead = nonEmpty(readyRemediationBucket.readKey(stateDir).head); } catch { launchHead = null; }
    }
    handedOffHead = nonEmpty((result?.artifacts as { remediationHandedOffHead?: unknown } | undefined)?.remediationHandedOffHead);
    attemptRef = projectedAttemptRef((result?.artifacts as { remediationAttemptRef?: unknown } | undefined)?.remediationAttemptRef);
  }
  return launchHead ? { remediation, stage: REMEDIATION_STAGE[remediation], launchHead, handedOffHead, attemptRef } : null; // allow-attempt-lineage: preserve the projected launch identity
}

/** HOK-3801: record that a remediation head has been handed off, through the
 *  stage-result writer, so the next disposition read treats this head as consumed:
 *  the shared decision returns `inactive` (`head-handed-off`) while the worktree
 *  head is the handed-off head — never `advanced` or `settled` for it again. */
export async function recordRemediationHandoff(stateDir: string, publishedHead: string): Promise<void> {
  try {
    const readyResult = await readStageResult({ featureDir: stateDir, stage: 'ready' });
    const launch = readReadyRemediationLaunch(stateDir, readyResult);
    if (!launch) return; // No active remediation to record.

    if (launch.handedOffHead === publishedHead) return; // Already recorded for this head.

    if (launch.remediation === 'ci') {
      // Update via the stage-result writer, preserving other artifacts.
      const existing = readyResult?.artifacts as Record<string, unknown> | undefined;
      await updateStageResult(stateDir, 'ready', {
        artifacts: {
          ...existing,
          type: 'ready' as const,
          remediationHandedOffHead: publishedHead, // mark this head as handed off
        },
      });
    } else if (launch.remediation === 'conflict') {
      // Update via the conflict-remediation marker writer.
      const markerHandle = { path: join(stateDir, '.conflict-remediation.json'), kind: 'conflict-remediation' };
      const marker = readMarker(markerHandle);
      if (marker.status === 'present') {
        const payload = marker.payload;
        writeMarker(markerHandle, {
          headSha: payload.headSha,
          reason: payload.reason,
          condition: payload.condition,
          detail: {
            ...payload.detail,
            handedOffHead: publishedHead, // mark this head as handed off
          },
        });
      }
    }
  } catch (error) {
    // Log and leave state unchanged on failure. The next pass's seam pre-check (branch-publication.ts)
    // will still make the retry a cheap no-op even without a recorded handoff.
    console.error('HOK-3801: recordRemediationHandoff failed:', error);
  }
}

export function evaluateReadyRemediationDisposition(opts: {
  stateDir: string; readyResult: Pick<StageResult, 'status' | 'startedAt' | 'artifacts'> | null;
  currentHead: string | null; getProgress: EvaluateStageAgentDispositionOptions['getProgress'];
}): ReadyRemediationDisposition {
  const launch = readReadyRemediationLaunch(opts.stateDir, opts.readyResult);
  if (!launch) return { kind: 'inactive', reason: opts.readyResult?.status === 'running' ? 'no-launch' : 'not-running', remediation: null, launchHead: null, currentHead: opts.currentHead, launchedAt: null };
  const disposition = evaluateStageAgentDisposition({ stateDir: opts.stateDir, stage: launch.stage, stageResult: opts.readyResult,
    currentHead: opts.currentHead, launchHead: launch.launchHead, handedOffHead: launch.handedOffHead, boundAttemptRef: launch.attemptRef, getProgress: opts.getProgress });
  return readyDispositionFromStage(disposition, launch, opts.currentHead);
}

/** Map the shared decision onto Ready's action contract. */
export function readyDispositionFromStage(
  disposition: Pick<StageAgentDisposition, 'kind' | 'reason' | 'blockingPrompt' | 'launch'>,
  launch: ReadyRemediationLaunch,
  currentHead: string | null,
): ReadyRemediationDisposition {
  // Ready must hold a recognised prompt: its `settled` action re-runs Ready,
  // while the shared stage actor escalates once and leaves the agent alive.
  const parkedAtPrompt = disposition.kind === 'settled' && disposition.blockingPrompt !== null;
  return {
    kind: parkedAtPrompt ? 'in-flight' : disposition.kind,
    reason: disposition.reason,
    remediation: launch.remediation,
    launchHead: launch.launchHead,
    currentHead,
    launchedAt: disposition.launch.launchedAt,
    blockingPrompt: disposition.blockingPrompt,
  };
}

export function gatherReadyTaskProgress(opts: {
  issue: string; session: string; worktree: string; stateDir: string;
  task?: Pick<TaskRecord, 'updated' | 'branch' | 'slug' | 'worktree' | 'status' | 'phase' | 'lifecycle' | 'windowId'>;
  readyResult: Pick<StageResult, 'status' | 'startedAt' | 'finishedAt' | 'artifacts'> | null; paneText?: string; panePid?: number | null; now?: Date;
}): TaskProgress {
  const launch = readReadyRemediationLaunch(opts.stateDir, opts.readyResult);
  return gatherStageTaskProgress({
    ...opts,
    stage: REMEDIATION_STAGE[remediationKind(opts.readyResult)],
    stageResult: opts.readyResult,
    boundAttemptRef: launch?.attemptRef ?? null,
  });
}

export type StageAgentDispositionKind = 'inactive' | 'advanced' | 'in-flight' | 'settled';

export type StageAgentEvidenceConfidence = 'high' | 'low' | 'unknown';

export type StageAgentWaitingOn =
  | { kind: 'operator'; detail?: string }
  | { kind: 'background'; detail?: string }
  | { kind: 'approval'; detail?: string };

export interface StageAgentLaunch {
  sessionRef: string;
  harness: 'claude-code' | 'codex' | 'native';
  launchedAt: string;
  attemptId: string;
  kind: OwnershipKind;
  stage?: OwnershipStage;
}

export interface StageAgentDisposition {
  kind: StageAgentDispositionKind;
  reason: string;
  stage: StageAgentStage;
  stageStatus: string | null;
  hasCompletionArtifact: boolean;
  blockingPrompt: BlockingPrompt | null;
  waitingOn: StageAgentWaitingOn | null;
  evidenceConfidence: StageAgentEvidenceConfidence;
  launch: {
    launchedAt: string | null;
    attemptId: string | null;
    sessionRef: string | null;
    headSha: string | null;
    harness: 'claude-code' | 'codex' | 'native' | null;
  };
  currentHead: string | null;
  /** HOK-3746: session resolved from pending: true when launch.sessionRef is present and not a `pending:` ref,
   *  false when a launch row exists but its session never resolved, null when there is no launch row. */
  sessionStarted?: boolean | null;
  /** HOK-3746: source from recorded agent exit (the launcher's `agent-exit` record, etc.). Set only when
   *  reason is `agent-exited`; null otherwise. */
  exitedSource?: AgentExitedSource | null;
  /** HOK-3747: reason from a controller-termination record (e.g. "operator-quit"). Set only when
   *  exitedSource is `controller-termination`; undefined otherwise. */
  exitedReason?: string;
  /** HOK-3746: true exactly when the agent's own transcript/hook recorded it stopping (idle or error) before
   *  a terminal result existed (reasons `agent-idle-after-launch` or `agent-<idle|error>-after-launch`). */
  ownTurnEnded?: boolean;
}

export type StageAgentProgress = Pick<
  TaskProgress,
  | 'agentRecord'
  | 'agentState'
  | 'agentIdle'
  | 'agentExited'
  | 'agentBackgroundLive'
  | 'blockingPrompt'
  | 'stalled'
  | 'ownedSessionIdleAt'
  | 'terminal'
>;

export interface StageAgentDispositionInput {
  stage: StageAgentStage;
  stageStatus: string | null;
  /** Completion marker accepted (e.g. `.coding-complete`) OR terminal status. */
  hasCompletionArtifact: boolean;
  launch: StageAgentLaunch | null;
  currentHead: string | null;
  launchHead: string | null;
  /** HOK-3801: a head already published for this stage; it is consumed. */
  handedOffHead?: string | null;
  progress: StageAgentProgress | null;
}

const LIVE_AGENT_STATES: ReadonlySet<HookState> = new Set<HookState>([
  'working',
  'waiting',
  'approval-needed',
  'blocked',
  'policy-denied',
]);

const SETTLED_AGENT_STATES: ReadonlySet<HookState> = new Set<HookState>(['idle', 'error']);

function isoToEpochSeconds(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
}

function isoToMs(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * HOK-3426: does a recorded exit fact refute a live agent record? A real agent
 * killed mid-tool leaves `working` (from the PreToolUse it died in) as its last
 * hook, so a live record may not outlive the exit written by the surface that
 * observed the process end.
 *
 * Compared on whole seconds: hook record timestamps are epoch seconds while the
 * exit fact is ISO, so the comparison is done in seconds. An exit in the same
 * second as the record counts (`>=`) — the record cannot be newer than an exit
 * in its own second.
 */
function exitFactBeatsRecord(exit: { at: string } | null, recordEpochSeconds: number): boolean {
  if (!exit) return false;
  const exitEpoch = isoToEpochSeconds(exit.at);
  if (exitEpoch === null) return false;
  return exitEpoch >= recordEpochSeconds;
}

/**
 * The stage's current launch: the newest `session-ownership` row that records
 * the stage's own launch, read from lossless history by the one canonical
 * selector (HOK-3447) — a repair that reused a legacy deterministic session id
 * is still the newest attempt. Returns null when no such row exists (the
 * launch happened outside the recorded path, or the stage has not run yet).
 */
export function readStageAgentLaunch(stateDir: string, stage: StageAgentStage, boundAttemptRef: TaskAttemptRef | null): StageAgentLaunch | null {
  const row = readLatestStageLaunch(stateDir, stage, boundAttemptRef);
  if (!row) return null;
  return {
    sessionRef: row.sessionRef,
    harness: row.harness,
    launchedAt: row.launchedAt,
    attemptId: row.attemptId,
    kind: row.kind,
    ...(row.stage ? { stage: row.stage } : {}),
  };
}

function waitingFromAgentState(state: HookState | null): StageAgentWaitingOn | null {
  switch (state) {
    case 'approval-needed':
      return { kind: 'approval', detail: 'approval-needed' };
    case 'waiting':
      return { kind: 'operator', detail: 'waiting' };
    case 'blocked':
      return { kind: 'operator', detail: 'blocked' };
    case 'policy-denied':
      return { kind: 'operator', detail: 'policy-denied' };
    default:
      return null;
  }
}

/**
 * Pure decision. Rules, in order (mirrors the Ready disposition, with the
 * three HOK-3386 additions marked):
 *
 * 1. Stage not running → `inactive` (`not-running`).
 * 2. HOK-3386: an explicit approval status is `inactive` (`awaiting-approval`);
 *    the workflow-state approval gate owns it.
 * 3. No launch row → `inactive` (`no-launch`) when nothing was ever
 *    recorded; else `in-flight` with `evidenceConfidence: 'unknown'`
 *    (`progress-unavailable`) to hold the arm.
 * 4. Launch head present + current head known + they differ → `advanced`
 *    (`head-moved`). CI remediation mostly.
 * 5. Probe failed → `in-flight` (`progress-unavailable`, unknown evidence).
 * 6. HOK-3386: the task's own PR/lifecycle evidence is already terminal
 *    (merged/closed/aborted) → `inactive` (`task-terminal`, high confidence).
 *    A stage whose status lags the task's true outcome is never acted on.
 * 7. HOK-3386: `blockingPrompt` → `settled` (`blocking-prompt:<id>`). The
 *    caller escalates once; it does NOT hold.
 * 8. Background live → `in-flight` (`background-work`, low confidence).
 * 9. Agent record at/after launch:
 *    - live state → `in-flight` (`agent-<state>`); fresh `waiting`/
 *      `approval-needed` carry a `waitingOn` — ENTIRELY skipped when a
 *      recorded exit fact is at/after the record (HOK-3426): a killed agent's
 *      last hook is `working` from the tool call it died in, so a live record
 *      may not outlive the recorded exit.
 *    - settled state → `settled` (`agent-<state>-after-launch`, high).
 * 10. HOK-3386: owned-session idle (agent's own transcript stop event) at/
 *    after launch → `settled` (`agent-idle-after-launch`, high).
 * 11. HOK-3426: a recorded exit fact (`agentExited` — the launcher's
 *    `agent-exit` record, the task row's recorded window slot reporting dead, or a
 *    controller-termination record) → `settled` (`agent-exited`, high). The
 *    pane descendant count never settles a stage: with no exit fact the stage
 *    falls through (`agent-stalled` once the stall clock fires).
 * 12. Stalled → `settled` (`agent-stalled`, high).
 * 13. Else → `in-flight` (`awaiting-agent-evidence`, unknown).
 */
export function decideStageAgentDisposition(input: StageAgentDispositionInput): StageAgentDisposition {
  const blockingPrompt = input.progress?.blockingPrompt?.id === 'codex_model_retirement'
    && input.launch?.harness !== 'codex' ? null : input.progress?.blockingPrompt ?? null;

  // HOK-3746: derive exit facts for use in kind detection
  const sessionStarted = input.launch
    ? !isPendingSessionRef(input.launch.sessionRef)
    : null;

  const base = {
    stage: input.stage,
    stageStatus: input.stageStatus,
    hasCompletionArtifact: input.hasCompletionArtifact,
    blockingPrompt,
    launch: {
      launchedAt: input.launch?.launchedAt ?? null,
      attemptId: input.launch?.attemptId ?? null,
      sessionRef: input.launch?.sessionRef ?? null,
      headSha: input.launchHead,
      harness: input.launch?.harness ?? null,
    },
    currentHead: input.currentHead,
    sessionStarted,
  };
  const result = (
    kind: StageAgentDispositionKind,
    reason: string,
    extra: Partial<StageAgentDisposition> = {},
  ): StageAgentDisposition => ({
    ...base,
    kind,
    reason,
    waitingOn: null,
    evidenceConfidence: 'unknown',
    exitedSource: undefined,
    ownTurnEnded: false,
    ...extra,
  });

  if (input.stageStatus === 'awaiting_user') {
    return result('inactive', 'awaiting-approval', {
      waitingOn: { kind: 'approval', detail: 'awaiting_user' },
      evidenceConfidence: 'low',
    });
  }
  if (input.stageStatus !== 'running') return result('inactive', 'not-running');

  if (!input.launch) {
    return result('inactive', 'no-launch');
  }

  // HOK-3801: a head already handed off is consumed — neither `advanced` nor
  // `settled` again; the controller's Ready check owns what follows.
  if (input.handedOffHead && input.handedOffHead === input.currentHead) {
    return result('inactive', 'head-handed-off', { evidenceConfidence: 'high' });
  }

  if (input.launchHead && input.currentHead && input.launchHead !== input.currentHead) {
    return result('advanced', 'head-moved', { evidenceConfidence: 'high' });
  }

  if (!input.progress) {
    return result('in-flight', 'progress-unavailable');
  }

  if (input.progress.terminal) {
    return result('inactive', 'task-terminal', { evidenceConfidence: 'high' });
  }

  const prompt = blockingPrompt;
  if (prompt) {
    return result('settled', `blocking-prompt:${prompt.id}`, {
      waitingOn: { kind: 'operator', detail: prompt.detail },
      evidenceConfidence: 'low',
    });
  }

  if (input.progress.agentBackgroundLive === true) {
    return result('in-flight', 'background-work', {
      waitingOn: { kind: 'background' },
      evidenceConfidence: 'low',
    });
  }

  // HOK-3642: agentRecord is already filtered by sessionRef in task-progress.ts
  // (the admission site). A foreign process's record is null here.
  const record = input.progress.agentRecord;
  const launchedEpoch = isoToEpochSeconds(input.launch.launchedAt);
  if (record?.state && launchedEpoch !== null && record.timestamp >= launchedEpoch) {
    if (LIVE_AGENT_STATES.has(record.state)) {
      // HOK-3426: a recorded exit at/after this live record refutes it. This
      // is the kill shape — the agent dies inside a tool call, so its last
      // hook is `working` and only the recorded exit knows better. Without an
      // exit fact the live record still holds (a long tool call is not an exit).
      if (!exitFactBeatsRecord(input.progress.agentExited, record.timestamp)) {
        return result('in-flight', `agent-${record.state}`, {
          waitingOn: waitingFromAgentState(record.state),
          evidenceConfidence: record.state === 'working' ? 'high' : 'low',
        });
      }
    }
    if (SETTLED_AGENT_STATES.has(record.state)) {
      return result('settled', `agent-${record.state}-after-launch`, {
        evidenceConfidence: 'high',
        ownTurnEnded: true,
      });
    }
  }

  // HOK-3386: an owned-session stop event (Codex task_complete, Claude Code
  // stop_hook_summary) at/after launch is an agent idle record. This is the
  // path a Codex interactive stage reaches — it has no hook adapter, so the
  // agent's own rollout is the only agent evidence.
  const ownedIdleMs = isoToMs(input.progress.ownedSessionIdleAt ?? null);
  const launchMs = isoToMs(input.launch.launchedAt);
  if (ownedIdleMs !== null && (launchMs === null || ownedIdleMs >= launchMs)) {
    return result('settled', 'agent-idle-after-launch', {
      evidenceConfidence: 'high',
      ownTurnEnded: true,
    });
  }

  // HOK-3426: settle on the ONE exit fact only. The pane descendant count
  // (`agentProcessLive`) is a name-resolved-pane proxy — it can name a
  // quarantined/recreated window or the right pane before its agent forked —
  // and must never settle a stage; with no exit fact we fall through.
  if (input.progress.agentExited) {
    const exitData: Record<string, unknown> = {
      evidenceConfidence: 'high',
      exitedSource: input.progress.agentExited.source ?? undefined,
    };
    if (input.progress.agentExited.reason) {
      exitData.exitedReason = input.progress.agentExited.reason;
    }
    return result('settled', 'agent-exited', exitData);
  }

  if (input.progress.stalled) {
    return result('settled', 'agent-stalled', { evidenceConfidence: 'high' });
  }

  return result('in-flight', 'awaiting-agent-evidence');
}

// ── Side-effectful entry point (reads the result + composes the progress) ──

export interface EvaluateStageAgentDispositionOptions {
  stateDir: string;
  stage: StageAgentStage;
  stageResult: Pick<StageResult, 'status' | 'startedAt' | 'artifacts'> | null;
  currentHead: string | null;
  /** Launch head from the caller's launch reader (Ready wraps this). */
  launchHead?: string | null;
  handedOffHead?: string | null;
  boundAttemptRef: TaskAttemptRef | null;
  /** Called only when liveness decides the outcome, with the same launch observation. */
  getProgress: (observation: Pick<GatherStageTaskProgressOptions, 'stage' | 'boundAttemptRef' | 'stageLaunch'>) => StageAgentProgress | null;
  /** The feature dir completion marker; defaults to `<stateDir>/.<stage>-complete`. */
  completionMarkerPath?: string;
}

/**
 * Candidate completion-artifact paths for a stage, in no particular order —
 * any one existing means the agent produced its output and settling is a
 * legitimate handoff, not an abandonment.
 *
 * Planning's agent-produced artifact is `plan.md`, not `.plan-approved`
 * (approval is a later HUMAN action, not agent evidence): checking only
 * `.plan-approved` here raced the monitor's own plan.md → `awaiting_user`
 * transition (same tick, but file existence is cheaper and unconditional),
 * so a planning agent that wrote plan.md and exited — the normal, expected
 * handoff to a human — could be declared `agent-exited` with no result and
 * sent through the stage-failure relaunch path before the monitor's own
 * reconciliation ever ran.
 */
function completionMarkerPathsForStage(stateDir: string, stage: StageAgentStage): string[] {
  switch (stage) {
    case 'planning':
      return [join(stateDir, 'plan.md'), join(stateDir, '.plan-approved')];
    case 'coding':
      return []; // Validated by acceptCodingCompletion, including when a path override is set.
    case 'review':
      return []; // HOK-3690: no agent-written marker; completion comes from the tool verdict
    default:
      return [join(stateDir, `.${stage}-complete`)];
  }
}

function stageHasCompletionArtifact(
  stateDir: string,
  stage: StageAgentStage,
  stageResult: Pick<StageResult, 'status'> | null,
  markerPath?: string,
): boolean {
  const terminalStatuses = new Set(['completed', 'failed', 'aborted', 'awaiting_user']);
  if (stageResult?.status && terminalStatuses.has(stageResult.status)) return true;
  if (stage === 'coding') return acceptCodingCompletion(stateDir).status === 'accepted';
  const candidates = markerPath ? [markerPath] : completionMarkerPathsForStage(stateDir, stage);
  for (const candidate of candidates) {
    try {
      statSync(candidate);
      return true;
    } catch {
      // Not present; try the next candidate.
    }
  }
  return false;
}

/**
 * Compose: read launch identity, decide. Progress is gathered lazily — only a
 * same-head running launch needs liveness. A throwing probe is a failed probe
 * (`progress-unavailable`).
 */
export function evaluateStageAgentDisposition(
  opts: EvaluateStageAgentDispositionOptions,
): StageAgentDisposition {
  const launch = readStageAgentLaunch(opts.stateDir, opts.stage, opts.boundAttemptRef);
  const stageStatus = opts.stageResult?.status ?? null;
  const hasCompletionArtifact = stageHasCompletionArtifact(opts.stateDir, opts.stage, opts.stageResult, opts.completionMarkerPath);
  const launchHead = opts.launchHead ?? null;

  const input: StageAgentDispositionInput = {
    stage: opts.stage,
    stageStatus,
    hasCompletionArtifact,
    launch,
    currentHead: opts.currentHead,
    launchHead,
    handedOffHead: opts.handedOffHead ?? null,
    progress: null,
  };
  const withoutProgress = decideStageAgentDisposition(input);
  if (stageStatus === 'running' && opts.boundAttemptRef && !launch) {
    return { ...withoutProgress, kind: 'in-flight', reason: 'bound-launch-unavailable', evidenceConfidence: 'unknown' };
  }
  if (stageStatus === 'running' && !opts.boundAttemptRef && !launch
      && (opts.stage === 'ready-remediation' || opts.stage === 'conflict-resolution')
      && !launchHead) {
    return withoutProgress;
  }
  if (stageStatus === 'running' && !opts.boundAttemptRef && !launch
      && opts.stage !== 'ready-remediation' && opts.stage !== 'conflict-resolution') {
    try {
      const progress = opts.getProgress({ stage: opts.stage, boundAttemptRef: opts.boundAttemptRef, stageLaunch: launch });
      if (progress?.agentExited) {
        return { ...withoutProgress, kind: 'settled', reason: 'agent-exited', evidenceConfidence: 'high' };
      }
    } catch {
      // Without a bound ref, a failed probe cannot turn an unrelated row into
      // exit evidence; retain the explicit unbound hold for recovery.
    }
    return { ...withoutProgress, kind: 'in-flight', reason: 'attempt-unbound', evidenceConfidence: 'unknown' };
  }
  if (withoutProgress.reason !== 'progress-unavailable') return withoutProgress;
  try {
    const progress = opts.getProgress({ stage: opts.stage, boundAttemptRef: opts.boundAttemptRef, stageLaunch: launch });
    // Read the completion artifact again AFTER the progress gather. An agent
    // writes its completion marker before it exits, and the gather is slow
    // (ps, hooks, transcripts, a terminal probe). Reading the marker first
    // let an agent that finished during the gather look like "exited with no
    // result", which relaunched the stage over finished work. Evidence that
    // the agent ended is only ever judged against a marker read after it.
    // Review publishes JSON without a marker. Refresh it through the same
    // schema-validating reader; the pre-probe snapshot can still say running
    // after the agent has completed and exited.
    const resultStage = opts.stage === 'ready-remediation' || opts.stage === 'conflict-resolution' ? 'ready' : opts.stage;
    const currentResult = readStageResultSync(opts.stateDir, resultStage) ?? opts.stageResult;
    const hasCompletionArtifactNow = hasCompletionArtifact
      || stageHasCompletionArtifact(opts.stateDir, opts.stage, currentResult, opts.completionMarkerPath);
    return decideStageAgentDisposition({ ...input, stageStatus: currentResult?.status ?? null,
      hasCompletionArtifact: hasCompletionArtifactNow, progress });
  } catch {
    return withoutProgress;
  }
}

// ── Progress gatherer for agent stages (Ready's gatherReadyTaskProgress delegates here) ──

export interface GatherStageTaskProgressOptions {
  issue: string;
  session: string;
  worktree: string;
  stateDir: string;
  stage: StageAgentStage;
  task?: Pick<TaskRecord, 'updated' | 'branch' | 'slug' | 'worktree' | 'status' | 'phase' | 'lifecycle' | 'windowId'>;
  stageResult: Pick<StageResult, 'startedAt' | 'finishedAt'> | null;
  boundAttemptRef: TaskAttemptRef | null;
  /** A launch already read for this stage and attempt in the same observation. */
  stageLaunch?: StageAgentLaunch | null;
  paneText?: string;
  panePid?: number | null;
  now?: Date;
}

function stageResultArtifactName(stage: StageAgentStage): string | null {
  switch (stage) {
    case 'planning':
    case 'coding':
    case 'review':
      return basename(getResultFilePath('', stage as StageName));
    default:
      return null;
  }
}

function fileMtimeIso(file: string): string | null {
  try {
    return statSync(file).mtime.toISOString();
  } catch {
    return null;
  }
}

/**
 * Compose task-progress for an agent stage. The stage-result start/finish/
 * mtime are controller writes (HOK-3422): they feed `lastTransitionAt` only,
 * never `lastProgressAt` / `stalled`. The HOK-3386 owned-session probe is
 * wired through `stageForOwnedSession`. The stall-clock anchor is the stage's
 * `session-ownership.launchedAt` when a launch row exists (HOK-3328); else it
 * falls back to the stage-result's `startedAt` (via the primitive's own
 * `readStageResult` for `planning` / `coding` / `review`).
 */
export function gatherStageTaskProgress(opts: GatherStageTaskProgressOptions): TaskProgress {
  const transitionInputs: TransitionInput[] = [];
  if (opts.stageResult?.startedAt) {
    transitionInputs.push({ at: opts.stageResult.startedAt, detail: `${opts.stage}.startedAt` });
  }
  if (opts.stageResult?.finishedAt) {
    transitionInputs.push({ at: opts.stageResult.finishedAt, detail: `${opts.stage}.finishedAt` });
  }
  const artifactName = stageResultArtifactName(opts.stage);
  if (artifactName) {
    const resolved = resolveTaskArtifact({
      issueId: opts.issue,
      slug: opts.task?.slug ?? basename(opts.stateDir),
      artifactName,
      worktreeDir: opts.worktree,
    });
    if (resolved) {
      const mtime = fileMtimeIso(resolved.path);
      if (mtime) transitionInputs.push({ at: mtime, detail: `${opts.stage}-result.mtime` });
    }
  }

  // HOK-3422: anchor the stall clock to the stage's session-ownership
  // `launchedAt` (set once before the agent starts, never rewritten by the
  // controller). Reader is {@link readStageAgentLaunch}, which covers every
  // harness including native.
  //
  // For `planning | coding | review`, no launch row falls through to the
  // primitive's own `readStageResult`, which reads the stage-result's
  // `startedAt` (the primitive's existing anchor). For `ready-remediation` /
  // `conflict-resolution`, the stage-result is `.ready-result.json`, whose
  // `startedAt` is the controller's Ready-check launch — NOT the remediation
  // agent's — and would silently trip the stall clock on a healthy CI wait.
  // So those two sub-stages pass `launchAtOverride: null` when no ownership
  // row exists, leaving the stall clock with no anchor and `stalled: false`.
  const stageLaunch = opts.stageLaunch === undefined
    ? readStageAgentLaunch(opts.stateDir, opts.stage, opts.boundAttemptRef)
    : opts.stageLaunch;
  const isReadySubStage = opts.stage === 'ready-remediation' || opts.stage === 'conflict-resolution';
  let launchAtOverride: string | null | undefined;
  if (stageLaunch?.launchedAt) {
    launchAtOverride = stageLaunch.launchedAt;
  } else if (isReadySubStage) {
    launchAtOverride = null;
  } else {
    launchAtOverride = undefined; // fall through to the primitive's stage-result read
  }

  // HOK-3426: scope the recorded exit fact to THIS stage and THIS attempt. A
  // record naming another phase (the coding pane's quarantine) or older than
  // the launch (a previous attempt) is never this stage's exit. The phase is
  // the stage name itself, which is the same name the launcher records (the
  // session-ownership kind) and the `--phase` the controller passes to
  // `stage_agent_teardown`; records with NO phase still count, because some
  // teardown paths (terminal cleanup, pane release, challenge cancel) do not
  // stamp one.
  const exitPhase: string = opts.stage;
  const exitSince = stageLaunch?.launchedAt
    ?? (isReadySubStage ? null : opts.stageResult?.startedAt ?? null);

  return getTaskProgress({
    issue: opts.issue,
    session: opts.session,
    task: opts.task,
    worktree: opts.worktree,
    featureDir: opts.stateDir,
    phase: opts.stage === 'planning' || opts.stage === 'coding' || opts.stage === 'review' ? opts.stage : 'ready',
    stageForOwnedSession: opts.stage,
    ownershipStateDir: opts.stateDir,
    extraTransitionInputs: transitionInputs,
    ...(launchAtOverride !== undefined ? { launchAtOverride } : {}),
    agentExitPhase: exitPhase,
    agentExitSince: exitSince,
    boundAttemptRef: opts.boundAttemptRef,
    paneText: opts.paneText,
    panePid: opts.panePid,
    now: opts.now,
  });
}
