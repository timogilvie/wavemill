/**
 * Live workflow-state invariant checker (HOK-3229).
 *
 * One detection-only pass over live workflow state that fires an urgent
 * finding when the mill is in a shape that should be impossible. Runs as a
 * tracked async job each monitor tick (HOK-3206 pattern) so the hot path is
 * never blocked. Consumes the canonical primitives
 * (`task-progress.ts`, `deriveMergeLabel()`, `validateTaskRecord()`,
 * `enumerateRetrySentinels()`, `enumerateConditionSidecars()`) and never
 * re-derives their decisions.
 *
 * Invariants (acceptance from HOK-3229):
 *  - I1  non-terminal task is making progress or has a waiting-on reason
 *  - I2  slot accounting matches live non-stub rows; no orphan stubs
 *  - I3  wm:ready/wm:blocked label equals deriveMergeLabel for ≥ 2 ticks
 *  - I4  Ready-pass PR without wm:ready and no merge activity for X minutes
 *        (replay case for HOK-3212)
 *  - I5  No condition marker outlives its condition
 *  - I6  Every tasks[id] validates against the A1 schema
 *  - I7  Every .retry-*-exhausted sentinel has its condition companion
 *  - I9  A control write against a settled or non-current run was refused
 *        at the task-record seam (HOK-3373, `task-settlement.ts`); late
 *        evidence writes are always accepted and never appear here
 *  - I10 A settled run has not converged: it still occupies a slot, is
 *        reappearing as active work after delivery, or owes Linear its
 *        rendered state, for ≥ N ticks (HOK-3373)
 *  - I11 The running mill's code (`millCodeSha`) is behind its base on a
 *        wavemill-owned path, or the install HEAD moved under it (HOK-3749)
 *
 * The library is pure. All IO (progress CLI, filesystem reads, PR cache)
 * happens in the CLI wrapper (`tools/state-invariants.ts`); callers pass
 * the gathered inputs to `evaluateInvariants(...)`.
 *
 * @module state-invariants
 */

import type { TaskProgress } from './task-progress.ts';
import type { CachedPullRequest } from './session-gh-cache.ts';
import type { WorkflowState, TaskRecord } from './workflow-state.ts';
import {
  deriveMergeLabel,
  type MergeLabelTaskView,
  type MergeLabelLiveState,
} from './merge-labels.ts';
import {
  validateTaskRecord,
  validateWorkflowState,
  workflowTaskEntries,
} from './workflow-state.ts';
import { getBlastRadius } from './blast-radius.ts';
import { linearSyncPending } from './linear-state-renderer.ts';
import { isSettled, type MutatorRejectionRecord } from './task-settlement.ts';
import { slotConsumesResource, isResourceDisposition } from './task-lifecycle.ts';
import { TEND_BLOCKED_LANE_FRESH_MS } from './wavemill-incident-tend-candidates.ts';
import { isWavemillOwnedInstallPath } from './native-agent/install-paths.ts';

// ── Public types ─────────────────────────────────────────────────────────────

export type InvariantId =
  | 'I1-progress'
  | 'I2-slots'
  | 'I3-label-mismatch'
  | 'I4-ready-stuck'
  | 'I5-stale-marker'
  | 'I6-schema'
  | 'I7-missing-condition-companion'
  | 'I8-bake-gate-stall'
  | 'I9-rejected-control-write'
  | 'I10-settled-non-convergence'
  | 'I11-mill-code-behind-base';

export interface InvariantViolation {
  invariantId: InvariantId;
  taskId?: string;
  prNumber?: number;
  severity: 'urgent';
  detectedAt: string;
  evidence: Record<string, unknown>;
  /** Stable per-condition dedup key. */
  signature: string;
}

export interface InvariantConfig {
  /** Minutes a Ready-pass PR can idle without wm:ready before I4 fires. */
  readyStuckMinutes: number;
  /** Ticks a label mismatch must persist before I3 fires. */
  labelMismatchGraceTicks: number;
  /** Ticks a stale condition marker must persist before I5 fires. */
  markerGraceTicks: number;
  /**
   * HOK-3238 post-promotion bake gate. Minutes after a `high`-blast-radius
   * commit lands on `main` during which the gate watches throughput. `0`
   * disables the gate.
   */
  bakeWindowMinutes: number;
  /**
   * HOK-3238 post-promotion bake gate. Minutes `tendHeartbeat.laneCondition
   * === 'idle-blocked-stall'` must have persisted (relative to the bake
   * commit) before I8 fires.
   */
  tendIdleStallMinutes: number;
  /** HOK-3373: ticks a settled run may stay unconverged before I10 fires. */
  settledGraceTicks: number;
}

export const DEFAULT_INVARIANT_CONFIG: InvariantConfig = {
  readyStuckMinutes: 15,
  labelMismatchGraceTicks: 2,
  markerGraceTicks: 2,
  bakeWindowMinutes: 120,
  tendIdleStallMinutes: 30,
  settledGraceTicks: 3,
};

/** Minimum shape consumed from the retry-sentinel enumerator. */
export interface RetrySentinelInfo {
  taskId: string;
  bucket: string;
  exhaustedPath: string;
  exhaustedExists: boolean;
  conditionPath: string;
  conditionExists: boolean;
}

/** Minimum shape consumed from the condition-sidecar enumerator. */
export interface ConditionSidecarInfo {
  taskId: string;
  path: string;
  /** Parsed JSON contents of the sidecar (null when unreadable). */
  raw: Record<string, unknown> | null;
  /** `expiresOn` triggers; empty when the sidecar is malformed or legacy. */
  expiresOn: string[];
  /** Head sha recorded in the condition block, if any. */
  recordedHead?: string;
  /** PR head oid recorded under `.observed.prHeadRefOid`, if any. */
  recordedPrHeadOid?: string;
  /** Deadline (`recheckAfter`) ISO, if any. */
  recordedDeadline?: string;
  /** Operator event seq recorded, if any. */
  recordedOperatorEventSeq?: number;
}

/** Observed world against which I5 evaluates each sidecar. */
export interface StateInspection {
  /** Current worktree HEAD per task id. */
  worktreeHeadsByTaskId: Map<string, string>;
  /** Operator event seq per task id (highest consumed/produced). */
  operatorEventSeqByTaskId: Map<string, number>;
  /** Live PR head oid per PR number. */
  prHeadByNumber: Map<number, string>;
  /** PR number per task id (built from workflow state .tasks[id].pr). */
  prNumberByTaskId: Map<string, number>;
  /** Current time (ms). */
  nowMs: number;
}

/** Serializable per-tick cache persisted across invariant-job invocations. */
export interface StateInvariantsCache {
  schemaVersion: 1;
  lastTickAt?: string;
  pr: Record<
    string,
    {
      lastHeadSha?: string;
      /** Count of consecutive ticks the label mismatch has been seen. */
      labelMismatchStreak: number;
      /** wm:ready / wm:blocked / none label seen last tick (HOK-3316). */
      lastLabel?: 'wm:ready' | 'wm:blocked' | null;
      /**
       * Ticks at this head whose label changed while it disagreed with
       * deriveMergeLabel (HOK-3316): a label that flips back and forth never
       * builds a consecutive streak, so it is counted separately.
       */
      labelFlipsAgainstDerived?: number;
    }
  >;
  marker: Record<
    string,
    {
      /** Count of consecutive ticks the marker's condition has been stale. */
      staleStreak: number;
    }
  >;
  signatures: Record<
    string,
    { firstSeenAt: string; lastSeenAt: string; timesSeen: number }
  >;
  /**
   * HOK-3373: consecutive ticks each settled run has stayed unconverged,
   * keyed by `<taskId>|<condition>`. Optional so caches written before I10
   * still parse.
   */
  settled?: Record<string, { streak: number }>;
}

export function createEmptyCache(): StateInvariantsCache {
  return { schemaVersion: 1, pr: {}, marker: {}, signatures: {} };
}

export interface EvaluateInvariantsInputs {
  state: WorkflowState;
  taskProgress: Map<string, TaskProgress>;
  prs: CachedPullRequest[];
  taskViews: Map<number, MergeLabelTaskView | null>;
  liveStates: Map<number, MergeLabelLiveState | null>;
  conditionSidecars: ConditionSidecarInfo[];
  retrySentinels: RetrySentinelInfo[];
  waitingOnByTaskId: Map<string, WaitingOnEvidence>;
  cache: StateInvariantsCache;
  stateInspection: StateInspection;
  config?: Partial<InvariantConfig>;
  /**
   * HOK-3238 bake-gate inputs. Each entry is a commit on `main` within the
   * bake window with its changed files; the checker filters to those still
   * within `bakeWindowMinutes` of `nowMs`. Default `[]` disables I8.
   */
  recentMainCommits?: ReadonlyArray<{ sha: string; committedAtMs: number; files: string[] }>;
  /**
   * HOK-3238 bake-gate input. The current tend heartbeat read from
   * `.wavemill/backstage-health.json` (`services.tend.{laneCondition,
   * heartbeatAt}`). `null` means the file is missing/malformed, which the
   * checker treats as "tend is not reporting a stall" → no violation.
   */
  tendHeartbeat?: TendHeartbeat | null;
  /**
   * HOK-3373 I9 input: `mutator-rejections.jsonl` lines inside the
   * rejection window (the CLI reads them; the evaluator stays pure).
   */
  mutatorRejections?: ReadonlyArray<MutatorRejectionRecord>;
  /**
   * HOK-3749 I11 input: the install's git facts, read by the CLI. Absent
   * (or null) means the CLI could not read them, and I11 cannot fire.
   */
  millCode?: MillCodeInputs | null;
}

/** Git facts about the running mill's own install (HOK-3749). */
export interface MillCodeInputs {
  /** Base branch the mill merges into (e.g. `auto/integration`). */
  baseBranch: string;
  /** `refs/remotes/origin/<baseBranch>` tip the commits were listed against. */
  originBaseSha?: string;
  /** Current install HEAD. */
  installHeadSha?: string;
  /** True iff the install's git common dir is the milled repo's. */
  installIsMilledRepo: boolean;
  /** `millCodeSha..origin/<baseBranch>` with changed files (bounded read). */
  commitsSinceMillCode: ReadonlyArray<{ sha: string; files: string[] }>;
}

/** Current tend heartbeat read for the bake gate (HOK-3238). */
export interface TendHeartbeat {
  laneCondition: string;
  heartbeatAtMs: number | null;
  blockedStreakMs?: number;
}

export interface WaitingOnEvidence {
  /** True iff any of `.needs-attention`, `.ready-waiting-on.json` exists (HOK-3360 removed `.needs-attention-transient`). */
  hasWaitingOnMarker: boolean;
  /** Human-readable detail for evidence (which marker was found). */
  detail?: string;
}

export interface EvaluateInvariantsResult {
  violations: InvariantViolation[];
  nextCache: StateInvariantsCache;
}

// ── Entry point ──────────────────────────────────────────────────────────────

const TERMINAL_PHASES = new Set([
  'aborted',
  'merged',
  'closed',
  'superseded',
  'done',
  'complete',
  'completed',
  'completed-external',
  'error',
]);

function isTerminalTask(task: TaskRecord, progress: TaskProgress | undefined): boolean {
  if (progress?.terminal) return true;
  if (typeof task.phase === 'string' && TERMINAL_PHASES.has(task.phase)) return true;
  if (typeof task.status === 'string' && TERMINAL_PHASES.has(task.status)) return true;
  const outcome = task.lifecycle?.workflowOutcome;
  if (typeof outcome === 'string' && outcome !== 'active') return true;
  return false;
}

/**
 * Classify a task row as a slot-consuming "live non-stub" row versus an
 * "orphan stub" (missing all four of phase/status/slug/lifecycle). Mirrors
 * `wm_orphan_stub` from `shared/lib/wavemill-common.sh`.
 */
export function isOrphanStub(task: TaskRecord): boolean {
  const phase = typeof task.phase === 'string' ? task.phase : '';
  const status = typeof task.status === 'string' ? task.status : '';
  const slug = typeof task.slug === 'string' ? task.slug : '';
  const lifecycle = task.lifecycle;
  return phase === '' && status === '' && slug === '' && (lifecycle === undefined || lifecycle === null);
}

export function evaluateInvariants(inputs: EvaluateInvariantsInputs): EvaluateInvariantsResult {
  const violations: InvariantViolation[] = [];
  const nextCache: StateInvariantsCache = {
    schemaVersion: 1,
    lastTickAt: new Date(inputs.stateInspection.nowMs).toISOString(),
    pr: {},
    marker: {},
    signatures: { ...inputs.cache.signatures },
    settled: {},
  };
  const config: InvariantConfig = { ...DEFAULT_INVARIANT_CONFIG, ...(inputs.config ?? {}) };

  checkInvariant1Progress(inputs, violations);
  checkInvariant2Slots(inputs, violations);
  checkInvariant3LabelMismatch(inputs, violations, nextCache, config);
  checkInvariant4ReadyStuck(inputs, violations, config);
  checkInvariant5StaleMarker(inputs, violations, nextCache, config);
  checkInvariant6Schema(inputs, violations);
  checkInvariant7MissingConditionCompanion(inputs, violations);
  checkInvariant8BakeGate(inputs, violations, config);
  checkInvariant9RejectedControlWrites(inputs, violations);
  checkInvariant10SettledNonConvergence(inputs, violations, nextCache, config);
  checkInvariant11MillCodeBehindBase(inputs, violations);

  // Update signatures journal: first-seen (new) and last-seen (repeat).
  const nowIso = new Date(inputs.stateInspection.nowMs).toISOString();
  const activeSignatures = new Set<string>();
  for (const v of violations) {
    activeSignatures.add(v.signature);
    const prev = nextCache.signatures[v.signature];
    if (prev) {
      nextCache.signatures[v.signature] = {
        firstSeenAt: prev.firstSeenAt,
        lastSeenAt: nowIso,
        timesSeen: prev.timesSeen + 1,
      };
    } else {
      nextCache.signatures[v.signature] = {
        firstSeenAt: nowIso,
        lastSeenAt: nowIso,
        timesSeen: 1,
      };
    }
  }
  // Garbage-collect signatures whose underlying violation no longer fires.
  for (const sig of Object.keys(nextCache.signatures)) {
    if (!activeSignatures.has(sig)) delete nextCache.signatures[sig];
  }

  return { violations, nextCache };
}

/** True iff `signature` is NEW this tick (not already in `cache.signatures`). */
export function isNewSignature(signature: string, previousCache: StateInvariantsCache): boolean {
  return !(signature in previousCache.signatures);
}

// ── I1: progress ─────────────────────────────────────────────────────────────

export function checkInvariant1Progress(
  inputs: EvaluateInvariantsInputs,
  out: InvariantViolation[],
): void {
  const nowIso = new Date(inputs.stateInspection.nowMs).toISOString();
  for (const [taskId, task] of workflowTaskEntries(inputs.state)) {
    const progress = inputs.taskProgress.get(taskId);
    if (!progress) continue;
    if (isTerminalTask(task, progress)) continue;
    if (!progress.stalled) continue;
    // Agent self-declared waiting (approval-needed, blocked, policy-denied,
    // waiting) is already suppressed inside `deriveTaskProgress`; a stalled
    // task that nonetheless has an on-disk waiting-on marker is also not a
    // violation (the operator has evidence).
    const waiting = inputs.waitingOnByTaskId.get(taskId);
    if (waiting?.hasWaitingOnMarker) continue;
    // Keyed on lastProgressAt so the signature stays stable while the stall
    // persists (each tick's rising stallMinutes would otherwise mint a fresh
    // signature and trigger an OS notification every tick — HOK-3229 §F9).
    const sig = `I1-progress:task=${taskId}:lastProgressAt=${progress.lastProgressAt ?? 'unknown'}`;
    out.push({
      invariantId: 'I1-progress',
      taskId,
      severity: 'urgent',
      detectedAt: nowIso,
      evidence: {
        taskId,
        phase: task.phase ?? null,
        status: task.status ?? null,
        lastProgressAt: progress.lastProgressAt,
        progressAgeMinutes: progress.progressAgeMinutes,
        stallMinutes: progress.stallMinutes,
        agentState: progress.agentState,
      },
      signature: sig,
    });
  }
}

// ── I2: slot accounting / orphan stubs ───────────────────────────────────────

export function checkInvariant2Slots(
  inputs: EvaluateInvariantsInputs,
  out: InvariantViolation[],
): void {
  const nowIso = new Date(inputs.stateInspection.nowMs).toISOString();
  for (const [taskId, task] of workflowTaskEntries(inputs.state)) {
    if (!isOrphanStub(task)) continue;
    out.push({
      invariantId: 'I2-slots',
      taskId,
      severity: 'urgent',
      detectedAt: nowIso,
      evidence: {
        taskId,
        missingFields: ['phase', 'status', 'slug', 'lifecycle'],
        consumesSlot: true,
      },
      signature: `I2-slots:task=${taskId}`,
    });
  }
}

// ── I3: label mismatch (with streak) ─────────────────────────────────────────

export function checkInvariant3LabelMismatch(
  inputs: EvaluateInvariantsInputs,
  out: InvariantViolation[],
  nextCache: StateInvariantsCache,
  config: InvariantConfig,
): void {
  const nowIso = new Date(inputs.stateInspection.nowMs).toISOString();
  // I3 fires at `streak >= graceTicks + 1` so default 2 → fires on tick 3
  // (matches task-packet §6 REQ-F3: "persists for at most 2 ticks"). I5 fires
  // at `streak >= graceTicks` (tick 2); the asymmetry is intentional.
  const graceTicks = Math.max(1, config.labelMismatchGraceTicks);

  for (const pr of inputs.prs) {
    if (pr.state && pr.state.toUpperCase() !== 'OPEN') continue;
    const prKey = String(pr.number);
    const prevEntry = inputs.cache.pr?.[prKey];
    const task = inputs.taskViews.get(pr.number);
    const liveState = inputs.liveStates.get(pr.number);
    if (!task || !liveState) {
      // Not a wavemill PR (no task view) or live state unavailable; skip.
      continue;
    }

    const labels = (pr.labels ?? [])
      .map((l) => (typeof l?.name === 'string' ? l.name : ''))
      .filter(Boolean);
    const hasReady = labels.includes('wm:ready');
    const hasBlocked = labels.includes('wm:blocked');
    const currentLabel: 'wm:ready' | 'wm:blocked' | null = hasReady
      ? 'wm:ready'
      : hasBlocked
        ? 'wm:blocked'
        : null;

    const decision = deriveMergeLabel(
      task,
      { number: pr.number, labels, headSha: pr.headRefOid ?? '' },
      liveState,
    );
    const derivedLabel = decision.label;
    const matches = derivedLabel === currentLabel;

    const prevHead = prevEntry?.lastHeadSha;
    const curHead = pr.headRefOid ?? '';
    const headChanged = prevHead && prevHead !== curHead;

    let streak = matches ? 0 : (prevEntry?.labelMismatchStreak ?? 0) + 1;
    if (headChanged) streak = matches ? 0 : 1;

    // HOK-3316: a writer outside deriveMergeLabel fighting the reconciler
    // flips the label every poll (PR #1697: wm:blocked ↔ wm:ready ~90s), so
    // the consecutive streak keeps resetting. Count flips at this head where
    // either side of the flip disagreed with the derived label.
    const labelChanged = prevEntry !== undefined && !headChanged && prevEntry.lastLabel !== undefined
      && prevEntry.lastLabel !== currentLabel;
    const flippedAgainstDerived = labelChanged && (!matches || prevEntry?.lastLabel !== derivedLabel);
    const flips = headChanged ? 0 : (prevEntry?.labelFlipsAgainstDerived ?? 0) + (flippedAgainstDerived ? 1 : 0);
    const flapping = flips >= graceTicks + 1;

    nextCache.pr[prKey] = {
      lastHeadSha: curHead,
      labelMismatchStreak: streak,
      lastLabel: currentLabel,
      labelFlipsAgainstDerived: flips,
    };

    if (!matches && (streak >= graceTicks + 1 || flapping)) {
      out.push({
        invariantId: 'I3-label-mismatch',
        prNumber: pr.number,
        severity: 'urgent',
        detectedAt: nowIso,
        evidence: {
          prNumber: pr.number,
          currentLabel,
          derivedLabel,
          reason: decision.label === 'wm:ready' ? undefined : decision.reason,
          streak,
          labelFlips: flips,
          headSha: curHead,
          taskId: task.linearIssueId,
        },
        signature: `I3-label-mismatch:pr=${pr.number}:head=${curHead}`,
      });
    }
  }
}

// ── I4: Ready-pass PR stuck without wm:ready (HOK-3212 replay) ───────────────

const LANE_LABELS = new Set(['wm:ready', 'wm:merging', 'wm:merged', 'wm:superseded']);

function isAllGreen(pr: CachedPullRequest): boolean {
  const rollup = (pr.statusCheckRollup ?? []) as Array<{
    name?: string;
    status?: string;
    conclusion?: string;
    state?: string;
  }>;
  if (!Array.isArray(rollup) || rollup.length === 0) return false;
  for (const check of rollup) {
    const status = (check.status ?? '').toUpperCase();
    const conclusion = (check.conclusion ?? '').toUpperCase();
    // Treat empty status/conclusion as pending.
    if (status && status !== 'COMPLETED') return false;
    if (conclusion && conclusion !== 'SUCCESS' && conclusion !== 'NEUTRAL' && conclusion !== 'SKIPPED') {
      return false;
    }
    if (!conclusion) return false;
  }
  return true;
}

export function checkInvariant4ReadyStuck(
  inputs: EvaluateInvariantsInputs,
  out: InvariantViolation[],
  config: InvariantConfig,
): void {
  const nowMs = inputs.stateInspection.nowMs;
  const nowIso = new Date(nowMs).toISOString();
  const thresholdMs = config.readyStuckMinutes * 60_000;

  for (const pr of inputs.prs) {
    if (pr.state && pr.state.toUpperCase() !== 'OPEN') continue;
    const task = inputs.taskViews.get(pr.number);
    if (!task) continue; // Not a wavemill PR.
    const labels = (pr.labels ?? [])
      .map((l) => (typeof l?.name === 'string' ? l.name : ''))
      .filter(Boolean);
    // Any lane label present means tend is driving it; not stuck.
    if (labels.some((l) => LANE_LABELS.has(l))) continue;
    if (!isAllGreen(pr)) continue;

    const updatedAt = pr.updatedAt ? Date.parse(pr.updatedAt) : NaN;
    if (!Number.isFinite(updatedAt)) continue;
    const ageMs = nowMs - updatedAt;
    if (ageMs < thresholdMs) continue;

    const liveState = inputs.liveStates.get(pr.number);
    const derived = liveState
      ? deriveMergeLabel(
          task,
          { number: pr.number, labels, headSha: pr.headRefOid ?? '' },
          liveState,
        )
      : null;

    out.push({
      invariantId: 'I4-ready-stuck',
      prNumber: pr.number,
      severity: 'urgent',
      detectedAt: nowIso,
      evidence: {
        prNumber: pr.number,
        headSha: pr.headRefOid ?? '',
        labels,
        statusCheckRollup: pr.statusCheckRollup ?? [],
        updatedAt: pr.updatedAt ?? null,
        ageMinutes: Math.floor(ageMs / 60_000),
        thresholdMinutes: config.readyStuckMinutes,
        derivedLabel: derived?.label ?? null,
        taskId: task.linearIssueId,
      },
      signature: `I4-ready-stuck:pr=${pr.number}:head=${pr.headRefOid ?? ''}`,
    });
  }
}

// ── I5: stale condition markers ─────────────────────────────────────────────

/**
 * Return the first expiry trigger that fires for the given sidecar against the
 * current state inspection, or `null` when none fires.
 *
 * Mirrors the predicates from `shared/lib/condition-reconciler.sh` (`head`,
 * `remote`, `deadline`, `operator-event`). The reconciler also handles
 * `review-artifact`, `review-artifact-substantive`, `ready-artifact`,
 * `waiting-on`: for I5 we only fire on the subset the detector can observe
 * cheaply (the reconciler-race safety grace handles the rest).
 */
export function expiredTriggerForSidecar(
  sidecar: ConditionSidecarInfo,
  inspection: StateInspection,
): string | null {
  for (const trigger of sidecar.expiresOn) {
    switch (trigger) {
      case 'head': {
        const current = inspection.worktreeHeadsByTaskId.get(sidecar.taskId);
        const recorded = sidecar.recordedHead;
        if (recorded && current && recorded !== current) {
          return `head:${recorded.slice(0, 7)}→${current.slice(0, 7)}`;
        }
        break;
      }
      case 'operator-event': {
        const seqNow = inspection.operatorEventSeqByTaskId.get(sidecar.taskId) ?? 0;
        const recorded = sidecar.recordedOperatorEventSeq ?? 0;
        if (seqNow > recorded) return `operator-event:${recorded}→${seqNow}`;
        break;
      }
      case 'deadline': {
        const recorded = sidecar.recordedDeadline;
        if (recorded) {
          const ms = Date.parse(recorded);
          if (Number.isFinite(ms) && inspection.nowMs >= ms) {
            return `deadline:${recorded}`;
          }
        }
        break;
      }
      case 'remote': {
        const recorded = sidecar.recordedPrHeadOid;
        if (!recorded) break;
        // Scope the comparison to the sidecar's own PR to avoid firing on
        // other active PRs whose heads naturally differ in a multi-PR mill.
        const ownPr = inspection.prNumberByTaskId.get(sidecar.taskId);
        if (ownPr === undefined) break;
        const headOid = inspection.prHeadByNumber.get(ownPr);
        if (headOid && headOid !== recorded) {
          return `remote:${recorded.slice(0, 7)}→${headOid.slice(0, 7)}`;
        }
        break;
      }
      default:
        break;
    }
  }
  return null;
}

export function checkInvariant5StaleMarker(
  inputs: EvaluateInvariantsInputs,
  out: InvariantViolation[],
  nextCache: StateInvariantsCache,
  config: InvariantConfig,
): void {
  const nowIso = new Date(inputs.stateInspection.nowMs).toISOString();
  const graceTicks = Math.max(1, config.markerGraceTicks);

  for (const sidecar of inputs.conditionSidecars) {
    const cacheKey = sidecar.path;
    const prev = inputs.cache.marker?.[cacheKey]?.staleStreak ?? 0;
    const trigger = expiredTriggerForSidecar(sidecar, inputs.stateInspection);
    const streak = trigger ? prev + 1 : 0;
    nextCache.marker[cacheKey] = { staleStreak: streak };

    if (trigger && streak >= graceTicks) {
      out.push({
        invariantId: 'I5-stale-marker',
        taskId: sidecar.taskId,
        severity: 'urgent',
        detectedAt: nowIso,
        evidence: {
          taskId: sidecar.taskId,
          markerPath: sidecar.path,
          expiredTrigger: trigger,
          streak,
        },
        signature: `I5-stale-marker:marker=${sidecar.path}:${trigger}`,
      });
    }
  }
}

// ── I6: schema ───────────────────────────────────────────────────────────────

export function checkInvariant6Schema(
  inputs: EvaluateInvariantsInputs,
  out: InvariantViolation[],
): void {
  const nowIso = new Date(inputs.stateInspection.nowMs).toISOString();
  // Whole-state check first.
  const whole = validateWorkflowState(inputs.state);
  if (!whole.valid) {
    out.push({
      invariantId: 'I6-schema',
      severity: 'urgent',
      detectedAt: nowIso,
      evidence: {
        scope: 'workflow-state',
        issues: whole.issues.slice(0, 5),
      },
      signature: `I6-schema:scope=workflow-state`,
    });
  }
  // Per-task check so an operator sees exactly which row is bad.
  for (const [taskId, task] of workflowTaskEntries(inputs.state)) {
    const res = validateTaskRecord(taskId, task);
    if (res.valid) continue;
    out.push({
      invariantId: 'I6-schema',
      taskId,
      severity: 'urgent',
      detectedAt: nowIso,
      evidence: {
        scope: 'task',
        taskId,
        issues: res.issues.slice(0, 5),
      },
      signature: `I6-schema:task=${taskId}`,
    });
  }
}

// ── I7: retry sentinel missing its condition companion ──────────────────────

export function checkInvariant7MissingConditionCompanion(
  inputs: EvaluateInvariantsInputs,
  out: InvariantViolation[],
): void {
  const nowIso = new Date(inputs.stateInspection.nowMs).toISOString();
  for (const sentinel of inputs.retrySentinels) {
    if (!sentinel.exhaustedExists) continue;
    if (sentinel.conditionExists) continue;
    out.push({
      invariantId: 'I7-missing-condition-companion',
      taskId: sentinel.taskId,
      severity: 'urgent',
      detectedAt: nowIso,
      evidence: {
        taskId: sentinel.taskId,
        bucket: sentinel.bucket,
        exhaustedPath: sentinel.exhaustedPath,
        conditionPath: sentinel.conditionPath,
      },
      signature: `I7-missing-condition-companion:task=${sentinel.taskId}:bucket=${sentinel.bucket}`,
    });
  }
}

// ── I8: post-promotion bake gate (HOK-3238) ─────────────────────────────────

/**
 * Post-promotion bake gate.
 *
 * After a `high`-blast-radius commit lands on `main`, watch throughput for
 * `bakeWindowMinutes` (default 120 min). Fire an urgent `I8-bake-gate-stall`
 * finding when tend is in an `idle-blocked-stall` for more than
 * `tendIdleStallMinutes` (default 30 min) after the promotion — which encodes
 * "nothing is moving" without a separate merge-rate meter. The signature is
 * stable per promotion so repeat ticks never spam past the first notification.
 *
 * `bakeWindowMinutes === 0` disables the gate (`WAVEMILL_BAKE_GATE_MINUTES=0`).
 */
export function checkInvariant8BakeGate(
  inputs: EvaluateInvariantsInputs,
  out: InvariantViolation[],
  config: InvariantConfig,
): void {
  if (!config.bakeWindowMinutes || config.bakeWindowMinutes <= 0) return;
  const commits = inputs.recentMainCommits ?? [];
  if (commits.length === 0) return;
  const nowMs = inputs.stateInspection.nowMs;
  const nowIso = new Date(nowMs).toISOString();
  const windowMs = config.bakeWindowMinutes * 60_000;
  const stallThresholdMs = config.tendIdleStallMinutes * 60_000;

  // The commit closest to `now` wins the signature — deterministic even when
  // two mill-core commits land within the window. All reports share one
  // signature so the OS notification fires once per promotion.
  let bakeCommit: { sha: string; committedAtMs: number; files: string[] } | null = null;
  for (const commit of commits) {
    if (commit.committedAtMs > nowMs) continue; // Future-dated — ignore.
    if (nowMs - commit.committedAtMs > windowMs) continue;
    if (getBlastRadius(commit.files) !== 'high') continue;
    if (!bakeCommit || commit.committedAtMs > bakeCommit.committedAtMs) {
      bakeCommit = commit;
    }
  }
  if (!bakeCommit) return;

  const tend = inputs.tendHeartbeat ?? null;
  if (!tend || tend.laneCondition !== 'idle-blocked-stall') return;
  const heartbeatMs = tend.heartbeatAtMs;
  if (heartbeatMs === null || !Number.isFinite(heartbeatMs)) return;
  // Heartbeat must be fresh — a stale heartbeat means tend is not reporting
  // the lane right now, so we cannot claim an ongoing stall (HOK-2595).
  if (nowMs - heartbeatMs > TEND_BLOCKED_LANE_FRESH_MS) return;
  // The stall must be *after* the promotion, by at least the configured
  // tendIdleStallMinutes margin.
  const stallDeltaMs = heartbeatMs - bakeCommit.committedAtMs;
  if (stallDeltaMs <= stallThresholdMs) return;

  const readyPrNumbers: number[] = [];
  for (const pr of inputs.prs) {
    const labels = (pr.labels ?? [])
      .map((l) => (typeof l?.name === 'string' ? l.name : ''))
      .filter(Boolean);
    if (labels.includes('wm:ready')) readyPrNumbers.push(pr.number);
  }

  out.push({
    invariantId: 'I8-bake-gate-stall',
    severity: 'urgent',
    detectedAt: nowIso,
    evidence: {
      commitSha: bakeCommit.sha,
      committedAt: new Date(bakeCommit.committedAtMs).toISOString(),
      bakeWindowMinutes: config.bakeWindowMinutes,
      tendLaneCondition: tend.laneCondition,
      tendHeartbeatAt: new Date(heartbeatMs).toISOString(),
      tendStallMinutes: Math.floor(stallDeltaMs / 60_000),
      tendStallThresholdMinutes: config.tendIdleStallMinutes,
      readyPrNumbers,
      filesChanged: bakeCommit.files.slice(0, 10),
      revertCommand: `git revert ${bakeCommit.sha}`,
    },
    signature: `I8:${bakeCommit.sha}`,
  });
}

// ── I9: refused control writes (HOK-3373) ────────────────────────────────────

/**
 * One finding per (task, reason) refused at the task-record seam inside the
 * rejection window, with the count and up to three examples. Only control
 * writes are ever refused, so a late evidence write (executed model, cost,
 * session resolution) can never fire this.
 */
export function checkInvariant9RejectedControlWrites(
  inputs: EvaluateInvariantsInputs,
  out: InvariantViolation[],
): void {
  const rejections = inputs.mutatorRejections ?? [];
  if (rejections.length === 0) return;
  const nowIso = new Date(inputs.stateInspection.nowMs).toISOString();
  const groups = new Map<string, MutatorRejectionRecord[]>();
  for (const rejection of rejections) {
    const key = `${rejection.issue}|${rejection.reason}`;
    const list = groups.get(key) ?? [];
    list.push(rejection);
    groups.set(key, list);
  }
  for (const [key, list] of [...groups.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const first = list[0]!;
    out.push({
      invariantId: 'I9-rejected-control-write',
      taskId: first.issue,
      severity: 'urgent',
      detectedAt: nowIso,
      evidence: {
        reason: first.reason,
        count: list.length,
        currentRunId: first.currentRunId,
        ...(first.settledOutcome ? { settledOutcome: first.settledOutcome } : {}),
        ...(first.expectedRunId ? { expectedRunId: first.expectedRunId } : {}),
        examples: list.slice(0, 3).map((r) => ({ field: r.field, attempted: r.attempted, writer: r.writer, at: r.at, mode: r.mode })),
      },
      signature: `I9:${key}`,
    });
  }
}

// ── I11: mill code behind its base (HOK-3749) ──────────────────────────────

/**
 * The one evaluator of mill-code currency. The run record carries
 * `millCodeSha` (install HEAD at startup); this fires when the mill merges
 * into a base whose wavemill-owned code has moved past it, or when the install
 * HEAD moved mid-run (the frozen monitor copy now sits on live libraries).
 * Applies only when the install is the milled repo. Signature is keyed on
 * `(runEpoch, origin base SHA)`: stable across ticks, and it clears once a new
 * run's `millCodeSha` catches up.
 */
export function checkInvariant11MillCodeBehindBase(
  inputs: EvaluateInvariantsInputs,
  out: InvariantViolation[],
): void {
  const mill = inputs.millCode;
  if (!mill || !mill.installIsMilledRepo) return;
  const millCodeSha = typeof inputs.state.millCodeSha === 'string' ? inputs.state.millCodeSha : '';
  if (!millCodeSha) return;
  const runEpoch = typeof inputs.state.runEpoch === 'string' ? inputs.state.runEpoch : 'unknown-run';

  const millCommits = mill.commitsSinceMillCode.filter((c) => c.files.some(isWavemillOwnedInstallPath));
  const installMoved = Boolean(mill.installHeadSha) && mill.installHeadSha !== millCodeSha;
  if (millCommits.length === 0 && !installMoved) return;

  const millFiles = [...new Set(millCommits.flatMap((c) => c.files.filter(isWavemillOwnedInstallPath)))];
  const reason = millCommits.length > 0 ? 'base-ahead-on-mill-code' : 'install-head-moved';
  const tip = mill.originBaseSha || mill.installHeadSha || 'unknown';
  out.push({
    invariantId: 'I11-mill-code-behind-base',
    severity: 'urgent',
    detectedAt: new Date(inputs.stateInspection.nowMs).toISOString(),
    evidence: {
      action: millCommits.length > 0
        ? `restart the mill: ${millCommits.length} commits touching mill code since start`
        : 'restart the mill: install HEAD moved since start (mixed-version run)',
      reason,
      runEpoch,
      millCodeSha,
      ...(mill.installHeadSha ? { installHeadSha: mill.installHeadSha } : {}),
      ...(mill.originBaseSha ? { originBaseSha: mill.originBaseSha } : {}),
      baseBranch: mill.baseBranch,
      commitsSinceMillCount: millCommits.length,
      filesChanged: millFiles.slice(0, 10),
    },
    signature: `I11:${runEpoch}:${tip}`,
  });
}

// ── I10: settled non-convergence (HOK-3373) ──────────────────────────────────

/** The unconverged conditions of one settled row (empty when converged). */
export function settledNonConvergence(
  taskId: string,
  task: TaskRecord,
  deliveredHistory: ReadonlySet<string>,
): string[] {
  const conditions: string[] = [];
  const lifecycle = task.lifecycle;
  if (isSettled(task)) {
    const disposition = lifecycle?.resourceDisposition;
    const retained = typeof lifecycle?.retention?.reason === 'string' && lifecycle.retention.reason.length > 0;
    if (isResourceDisposition(disposition) && slotConsumesResource(disposition) && !retained) {
      conditions.push('occupies-slot');
    }
    if (linearSyncPending(taskId, task)) conditions.push('linear-unsynced');
  } else if (deliveredHistory.has(taskId)) {
    // A delivered run settles once: an open row for the same key after a
    // merged tombstone is delivered work reappearing as active.
    conditions.push('reappeared-active');
  }
  return conditions;
}

function deliveredHistoryKeys(state: WorkflowState): Set<string> {
  const keys = new Set<string>();
  const history = state.terminalTaskHistory;
  const tasks = history && typeof history === 'object' && !Array.isArray(history)
    ? (history as Record<string, unknown>).tasks
    : undefined;
  if (tasks && typeof tasks === 'object' && !Array.isArray(tasks)) {
    for (const [key, entry] of Object.entries(tasks as Record<string, unknown>)) {
      if (entry && typeof entry === 'object' && (entry as Record<string, unknown>).workflowOutcome === 'merged') keys.add(key);
    }
  }
  return keys;
}

/**
 * Fire when a settled run stays unconverged for `settledGraceTicks`
 * consecutive ticks: it still consumes a slot with no retention reason,
 * still owes Linear its rendered state, or (for a delivered key) an open row
 * has reappeared. One signature per (task, condition).
 */
export function checkInvariant10SettledNonConvergence(
  inputs: EvaluateInvariantsInputs,
  out: InvariantViolation[],
  nextCache: StateInvariantsCache,
  config: InvariantConfig,
): void {
  const nowIso = new Date(inputs.stateInspection.nowMs).toISOString();
  const previous = inputs.cache.settled ?? {};
  const settled: Record<string, { streak: number }> = {};
  const delivered = deliveredHistoryKeys(inputs.state);
  for (const [taskId, task] of workflowTaskEntries(inputs.state)) {
    for (const condition of settledNonConvergence(taskId, task, delivered)) {
      const key = `${taskId}|${condition}`;
      const streak = (previous[key]?.streak ?? 0) + 1;
      settled[key] = { streak };
      if (streak < config.settledGraceTicks) continue;
      out.push({
        invariantId: 'I10-settled-non-convergence',
        taskId,
        severity: 'urgent',
        detectedAt: nowIso,
        evidence: {
          condition,
          ticks: streak,
          graceTicks: config.settledGraceTicks,
          workflowOutcome: task.lifecycle?.workflowOutcome ?? null,
          resourceDisposition: task.lifecycle?.resourceDisposition ?? null,
          runId: task.runId ?? null,
          ...(condition === 'linear-unsynced' ? { linearSyncedState: task.linearSyncedState ?? null } : {}),
        },
        signature: `I10:${key}`,
      });
    }
  }
  nextCache.settled = settled;
}

// ── Helpers for CLI (sidecar parser, waiting-on evidence) ────────────────────

/**
 * Parse a raw condition-sidecar JSON payload into the structured info the
 * invariant checker needs. Fail-safe: a malformed sidecar yields an entry
 * with empty `expiresOn`, which never fires.
 */
export function parseConditionSidecar(
  taskId: string,
  path: string,
  raw: string | null,
): ConditionSidecarInfo {
  if (raw === null) {
    return { taskId, path, raw: null, expiresOn: [] };
  }
  let parsed: Record<string, unknown> | null = null;
  try {
    const value = JSON.parse(raw) as unknown;
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      parsed = value as Record<string, unknown>;
    }
  } catch {
    return { taskId, path, raw: null, expiresOn: [] };
  }
  if (!parsed) return { taskId, path, raw: null, expiresOn: [] };
  const condition = parsed.condition && typeof parsed.condition === 'object' && !Array.isArray(parsed.condition)
    ? (parsed.condition as Record<string, unknown>)
    : parsed;
  const expiresOnRaw = Array.isArray(condition.expiresOn) ? (condition.expiresOn as unknown[]) : [];
  const expiresOn = expiresOnRaw
    .filter((v): v is string => typeof v === 'string');
  const headRaw = typeof condition.head === 'string' ? condition.head : undefined;
  const recordedHead = headRaw ? headRaw.split(':')[0] : undefined;
  const observed = condition.observed && typeof condition.observed === 'object' && !Array.isArray(condition.observed)
    ? (condition.observed as Record<string, unknown>)
    : undefined;
  const recordedPrHeadOid = typeof observed?.prHeadRefOid === 'string' ? (observed.prHeadRefOid as string) : undefined;
  const recordedDeadline = typeof condition.recheckAfter === 'string' ? (condition.recheckAfter as string) : undefined;
  const seq = typeof condition.operatorEventSeq === 'number' ? (condition.operatorEventSeq as number) : undefined;
  return {
    taskId,
    path,
    raw: parsed,
    expiresOn,
    recordedHead,
    recordedPrHeadOid,
    recordedDeadline,
    recordedOperatorEventSeq: seq,
  };
}
