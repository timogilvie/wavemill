/**
 * Workflow cost metering for the eval entrypoints (HOK-3328): the one path
 * from a finished task's *owned* sessions to the `WorkflowCostOutcome` an eval
 * record persists.
 *
 * 1. Read the task's `.session-ownership.jsonl` (live or archived) — the only
 *    answer to "which sessions belong to this task". Pending Codex refs are
 *    resolved once from their rollouts' launch nonce.
 * 2. Optionally fetch OpenRouter exact charges for the owned native turns
 *    (`exactPricing`; the eval orchestrator opts in, the post-completion hook
 *    does not).
 * 3. Measure the owned session ids with `@hokusai/costs` (`measure.ts`):
 *    `workflowCost` is its cross-harness `totalUsd`, `byHarness` its slices,
 *    and the same report run over each kind group / each session gives the
 *    per-kind and per-session costs. Wavemill prices nothing and picks no
 *    harness.
 *
 * Never throws for a metering problem: a measurement failure is logged and
 * becomes an `adapter_error` outcome, a failed exact-pricing lookup is logged
 * and the turns keep their local estimates. No owned session is `no_sessions`,
 * never `$0`. Cost must never fail an eval.
 *
 * `@hokusai/costs` is imported lazily (`loadMeasure`), so eval entrypoints
 * still load under a stale install and the failure surfaces here instead.
 *
 * @module sdk-task-cost/meter
 */

import { dirname } from 'node:path';
import { readFileSync } from 'node:fs';
import { projectTaskAttemptRef } from '../attempt-identity.ts';
import type { IngestUsageInput } from '@hokusai/costs';
import { errorMessage } from '../error-utils.ts';
import { getEffectiveRegistry, resolveModelRegistryKey } from '../model-registry.ts';
import {
  fetchOpenRouterGenerationEvidence,
  isExactPricingEnabled,
  type ExactPricingOptions,
} from '../pricing/openrouter-exact-pricing.ts';
import type { PricingTable } from '../pricing/model-pricing.ts';
import type { OpenRouterGenerationCost } from '../pricing/openrouter-exact-pricing.ts';
import { NativeSessionAdapter, nativeSessionObservations, nativeTurnUsage, resolveClaudeProjectsDirsFor, resolveCodexSessionRoots, type NativeSessionUsageRecord } from '../session-adapters.ts';
import {
  exactRows,
  groupByExecutionStage,
  groupByKind,
  locateLaunchHistory,
  getSdkMeteringProjection,
  resolveOwnershipPendingRefs,
  type ExecutionStage,
  type SessionOwnershipRow,
} from '../session-ownership.ts';
import type { NativeProviderExecution, WorkflowCostFailure, WorkflowCostOutcome } from '../workflow-cost.ts';
import type { TaskCostSummaryV1 } from './contract.ts';
import type { MeasureOwnedSessionsInput } from './measure.ts';
import { projectReportToWorkflowCost, reportCostUsd } from './project.ts';

type MeasureModule = Pick<typeof import('./measure.ts'), 'measureOwnedSessions' | 'pricingUsedFor' | 'extractOwnedSessionUsageRows'>;
type PriceOverrideModule = Pick<typeof import('./price-overrides.ts'), 'buildHostPriceOverrides'>;

export type WorkflowCostMeterReason =
  /** The SDK measured the owned sessions: its report is the outcome. */
  | 'sdk_report'
  /** No launch row names a session, or the owned sessions left no usage. */
  | 'no_owned_sessions'
  /** Measurement threw (stale SDK, unreadable record, contract violation). */
  | 'collection_failed';

export interface MeterWorkflowCostInput {
  worktreePath: string;
  featureDir?: string;
  branchName: string;
  repoDir?: string;
  issueId?: string;
  /** Feature slug; locates the live ownership record (the archive is keyed by issue). */
  slug?: string | null;
  /** Owned sessions; read from the task's ownership record when omitted. */
  ownership?: readonly SessionOwnershipRow[];
  /** Rate table handed to the SDK as price overrides. */
  pricingTable?: PricingTable;
  /** Log prefix, e.g. `Post-completion eval`. */
  label: string;
  /** Opt in to OpenRouter exact charges for native turns. */
  exactPricing?: ExactPricingOptions;
  /** Transcript locations; derived from the rows' cwd / the worktree when omitted. */
  roots?: { claude?: readonly string[]; codex?: readonly string[] };
  /** Native transcript telemetry; scanned from the worktree/repo runs when omitted. */
  nativeSessions?: readonly NativeSessionUsageRecord[];
  /** End of the attribution window (defaults to now). */
  now?: () => Date;
  /** Loads `@hokusai/costs` lazily; injected by tests. */
  loadMeasure?: () => Promise<MeasureModule & PriceOverrideModule>;
  logger?: Pick<Console, 'log' | 'warn'>;
}

/** The SDK's figures for one owned session (copied, never computed). */
export interface OwnedSessionCost {
  totalUsd: number | null;
  actualUsd: number | null;
  estimatedUsd: number | null;
  coverage: 'complete' | 'partial' | 'unavailable' | 'known_zero';
  costSource: 'provider_reported' | 'local_estimate' | 'mixed' | 'none';
  pricingRevision: string | null;
}

export interface MeteredWorkflowCost {
  outcome: WorkflowCostOutcome;
  reason: WorkflowCostMeterReason;
  /** Raw SDK summaries, persisted as `taskCostSummary` evidence. */
  summaries: TaskCostSummaryV1[] | null;
  /** Every owned row (pending Codex refs resolved where possible). */
  owned: SessionOwnershipRow[];
  /** SDK report per owned sessionRef, for `executionEconomics`. */
  sessionCosts: Map<string, OwnedSessionCost>;
  /**
   * Per-session SDK usage rows, grouped by `sessionRef` (HOK-3407). Empty
   * when metering was skipped or returned no sessions. Used by
   * `executionEconomics` and `executed-model-resolver` so transcript bytes
   * are parsed once per task.
   */
  sessionUsageRows: Map<string, readonly IngestUsageInput[]>;
  /** Harness tag per sessionRef so downstream stamps the right contract version. */
  sessionHarness: Map<string, 'claude-code' | 'codex'>;
  /**
   * Raw SDK task-cost summaries over the sessions of each execution stage
   * (`executionStageForRow`, HOK-3415): one per harness. The v4 contribution
   * row carries one `stage_executions[]` entry per `(stage, harness)` built
   * from these, so a helper session counts in the stage it served and a
   * repair stage never folds into the coder's.
   */
  summariesByStage: Map<ExecutionStage, TaskCostSummaryV1[]>;
}

const defaultLoadMeasure = async (): Promise<MeasureModule & PriceOverrideModule> => {
  const [measure, overrides] = await Promise.all([import('./measure.ts'), import('./price-overrides.ts')]);
  return { ...measure, ...overrides };
};

function ownedNativeSessions(input: MeterWorkflowCostInput, rows: readonly SessionOwnershipRow[], recordFile?: string): NativeSessionUsageRecord[] {
  const refs = new Set(rows.filter((row) => row.harness === 'native').map((row) => row.sessionRef));
  if (refs.size === 0) return [];
  const sessions = input.nativeSessions ?? new NativeSessionAdapter().scan({
    worktreePath: input.worktreePath,
    branchName: input.branchName,
    repoDir: input.repoDir,
    issueId: input.issueId,
    ...((input.featureDir || recordFile) ? { featureDir: input.featureDir ?? dirname(recordFile!) } : {}),
    sessionRefs: [...refs],
  })?.nativeSessions ?? [];
  return sessions.filter((session) => refs.has(session.sessionId));
}

async function resolveExactGenerations(
  nativeSessions: readonly NativeSessionUsageRecord[],
  options: ExactPricingOptions | undefined,
  label: string,
  logger: Pick<Console, 'log' | 'warn'>,
): Promise<Map<string, OpenRouterGenerationCost> | undefined> {
  if (!options || !isExactPricingEnabled(options) || nativeSessions.length === 0) return undefined;
  try {
    return await fetchOpenRouterGenerationEvidence(nativeSessions
      .filter(session => session.provider === 'openrouter')
      .flatMap(session => session.responseIds), { logger, ...options });
  } catch (error) {
    logger.warn(`${label}: OpenRouter exact pricing skipped — ${errorMessage(error)}`);
    return undefined;
  }
}

/** One observation per owned response; no allocation across reused session refs. */
function providerExecutions(
  sessions: readonly NativeSessionUsageRecord[],
  owned: readonly SessionOwnershipRow[],
  generations: ReadonlyMap<string, OpenRouterGenerationCost> | undefined,
): NativeProviderExecution[] {
  return nativeSessionObservations(sessions).map(({ session, turn, observationId }) => ({
    observationId,
    sessionRef: session.sessionId,
    ownershipAttemptIds: [...new Set(owned.filter(row => row.harness === 'native' && row.sessionRef === session.sessionId).map(row => row.attemptId))],
    responseId: turn.responseId ?? null,
    transport: session.provider,
    requestedModel: session.requestedModel ?? null,
    ...turn.providerRequest,
    usage: nativeTurnUsage(turn),
    responseModel: turn.responseModel ?? null,
    generation: session.provider === 'openrouter' && turn.responseId ? generations?.get(turn.responseId) ?? null : null,
  }));
}

function failure(
  status: WorkflowCostFailure['status'],
  reason: string,
  input: MeterWorkflowCostInput,
  extra: Partial<WorkflowCostFailure['diagnostics']> = {},
): WorkflowCostFailure {
  return {
    status,
    reason,
    diagnostics: { worktreePath: input.worktreePath, branchName: input.branchName, ...extra },
  };
}

export async function meterWorkflowCost(input: MeterWorkflowCostInput): Promise<MeteredWorkflowCost> {
  const logger = input.logger ?? console;
  const empty = {
    summaries: null,
    sessionCosts: new Map<string, OwnedSessionCost>(),
    sessionUsageRows: new Map<string, readonly IngestUsageInput[]>(),
    sessionHarness: new Map<string, 'claude-code' | 'codex'>(),
    summariesByStage: new Map<ExecutionStage, TaskCostSummaryV1[]>(),
  };

  let owned: SessionOwnershipRow[];
  let recordFile: string | undefined;
  const codexRoots = [...(input.roots?.codex ?? resolveCodexSessionRoots(input.repoDir, input.issueId))];
  try {
    if (input.ownership) {
      owned = [...input.ownership];
    } else {
      const located = locateLaunchHistory({
        repoDir: input.repoDir,
        issueId: input.issueId,
        slug: input.slug,
        worktreePath: input.worktreePath,
      });
      owned = located.rows;
      recordFile = located.files[0];
      if (located.malformedLines > 0) {
        logger.warn(`${input.label}: session ownership — skipped ${located.malformedLines} malformed line(s)`);
      }
    }
    // HOK-3554: one resolved-ownership reader; private resolver removed.
    // When the caller handed in rows without a record file, resolve in memory
    // only (the empty stateDir makes `appendSessionRefResolution` a no-op write
    // attempt that `resolveOwnershipPendingRefs` reports and ignores).
    owned = resolveOwnershipPendingRefs(owned, recordFile ? dirname(recordFile) : '', codexRoots, logger);
  } catch (error) {
    const message = errorMessage(error);
    logger.warn(`${input.label}: session ownership unreadable — ${message}`);
    return { ...empty, owned: [], outcome: failure('adapter_error', `Session ownership unreadable: ${message}`, input), reason: 'collection_failed' };
  }

  // Stage/cost decisions may not attribute an unbound or foreign task row.
  // Preserve the lossless `owned` history for evidence, but only project rows
  // stamped for this explicit issue when the caller names its task directory.
  const boundAttempts = new Map<string, NonNullable<SessionOwnershipRow['attemptRef']>>();
  if (input.featureDir) {
    for (const stage of ['planning', 'coding', 'review'] as const) {
      try {
        const result = JSON.parse(readFileSync(`${input.featureDir}/.${stage}-result.json`, 'utf8')) as { attemptRef?: SessionOwnershipRow['attemptRef'] };
        if (result.attemptRef) boundAttempts.set(stage, result.attemptRef);
      } catch { /* Missing or malformed stage results do not create an attribution anchor. */ }
    }
  }
  const costRows = input.featureDir && input.issueId
    ? owned.filter((row) => {
      if (!row.stage) return true;
      const ref = row.attemptRef;
      if (!ref || ref.task_id !== input.issueId) return false;
      const bound = row.stage ? boundAttempts.get(row.stage) : undefined;
      if (!bound) return false;
      let rowRef: ReturnType<typeof projectTaskAttemptRef>;
      let boundRef: ReturnType<typeof projectTaskAttemptRef>;
      try {
        rowRef = projectTaskAttemptRef({ taskId: ref.task_id, sdkRunId: ref.run_id, stageAttemptId: ref.stage_attempt_id });
        boundRef = projectTaskAttemptRef({ taskId: bound.task_id, sdkRunId: bound.run_id, stageAttemptId: bound.stage_attempt_id });
      } catch { return false; }
      return !!rowRef && !!boundRef && rowRef.task_id === boundRef.task_id
        && rowRef.run_id === boundRef.run_id && rowRef.stage_attempt_id === boundRef.stage_attempt_id;
    })
    : owned;
  const measured = exactRows(getSdkMeteringProjection(costRows));
  const pending = costRows.length - exactRows(costRows).length;
  if (pending > 0) {
    logger.warn(`${input.label}: ${pending} owned Codex session(s) never resolved to a thread id; not costed`);
  }
  if (measured.length === 0) {
    return {
      ...empty,
      owned,
      outcome: failure('no_sessions', 'No session-ownership row names a session for this task', input, {
        sessionFilesFound: 0,
        matchingTurns: 0,
      }),
      reason: 'no_owned_sessions',
    };
  }

  try {
    const sdk = await (input.loadMeasure ?? defaultLoadMeasure)();
    const nativeSessions = ownedNativeSessions(input, measured, recordFile);
    const exactGenerations = await resolveExactGenerations(nativeSessions, input.exactPricing, input.label, logger);
    const registry = getEffectiveRegistry(input.repoDir);
    const endedAt = (input.now?.() ?? new Date()).toISOString();
    const startedAt = measured.map((row) => row.launchedAt).sort()[0];
    const base: Omit<MeasureOwnedSessionsInput, 'rows'> = {
      taskId: input.issueId ?? 'unknown-task',
      claudeRoots: [...(input.roots?.claude ?? resolveClaudeProjectsDirsFor(
        measured.filter(row => row.harness === 'claude-code').map(row => row.cwd || input.worktreePath), input.repoDir, input.issueId,
      ))],
      codexRoots,
      nativeSessions,
      priceOverrides: sdk.buildHostPriceOverrides(input.pricingTable),
      window: { startedAt, endedAt },
      ...(exactGenerations && exactGenerations.size > 0 ? { exactGenerations } : {}),
      registryLookup: (modelId) => resolveModelRegistryKey(registry, modelId),
    };

    const report = await sdk.measureOwnedSessions({ ...base, rows: measured });
    if (report.eventCount === 0) {
      return {
        ...empty,
        owned,
        outcome: failure('no_sessions', `${measured.length} owned session(s) left no usage on disk`, input, {
          sessionFilesFound: report.source.sessionFileCount,
          matchingTurns: 0,
        }),
        reason: 'no_owned_sessions',
      };
    }

    const byKind: Record<string, number | null> = {};
    for (const [kind, rows] of groupByKind(measured)) {
      byKind[kind] = (await sdk.measureOwnedSessions({ ...base, rows })).totalUsd;
    }
    const summariesByStage = new Map<ExecutionStage, TaskCostSummaryV1[]>();
    for (const [stage, rows] of groupByExecutionStage(measured)) {
      summariesByStage.set(stage, [...(await sdk.measureOwnedSessions({ ...base, rows })).summaries]);
    }
    const sessionCosts = new Map<string, OwnedSessionCost>();
    for (const row of measured) {
      const session = await sdk.measureOwnedSessions({ ...base, rows: [row] });
      if (session.eventCount === 0) continue;
      sessionCosts.set(row.sessionRef, {
        totalUsd: session.totalUsd,
        actualUsd: session.actualUsd,
        estimatedUsd: session.estimatedUsd,
        coverage: session.coverage.status,
        costSource: session.source.cost,
        pricingRevision: session.pricing.revision,
      });
    }

    const nativeProviderExecutions = providerExecutions(nativeSessions, owned, exactGenerations);
    const outcome = { ...projectReportToWorkflowCost(report, sdk.pricingUsedFor(report, input.pricingTable)), byKind,
      ...(nativeProviderExecutions.length ? { nativeProviderExecutions } : {}) };
    const harnesses = Object.entries(outcome.byHarness ?? {})
      .map(([harness, usd]) => `${harness}: ${usd === null ? 'unresolved' : `$${usd.toFixed(4)}`}`)
      .join('; ');
    logger.log(`${input.label}: @hokusai/costs total $${reportCostUsd(report).toFixed(4)} over ${measured.length} owned session(s) (${harnesses}; coverage ${report.coverage.status})`);

    // Per-session SDK usage rows (HOK-3407): downstream readers
    // (execution-economics, executed-model-resolver) use these so transcript
    // bytes are parsed once per task. A failure here is non-fatal — cost still
    // succeeds — and the maps surface empty.
    let sessionUsageRows = empty.sessionUsageRows;
    let sessionHarness = empty.sessionHarness;
    try {
      const rows = sdk.extractOwnedSessionUsageRows({ ...base, rows: measured });
      sessionUsageRows = new Map<string, readonly IngestUsageInput[]>();
      sessionHarness = new Map<string, 'claude-code' | 'codex'>();
      for (const [sessionId, inputs] of rows.claude) {
        sessionUsageRows.set(sessionId, inputs);
        sessionHarness.set(sessionId, 'claude-code');
      }
      for (const [sessionId, inputs] of rows.codex) {
        sessionUsageRows.set(sessionId, inputs);
        sessionHarness.set(sessionId, 'codex');
      }
    } catch (rowsErr) {
      logger.warn(`${input.label}: @hokusai/costs per-session usage rows unavailable — ${errorMessage(rowsErr)}`);
    }

    return { outcome, reason: 'sdk_report', summaries: [...report.summaries], owned, sessionCosts, sessionUsageRows, sessionHarness, summariesByStage };
  } catch (error) {
    const message = errorMessage(error);
    logger.warn(`${input.label}: @hokusai/costs measurement failed — ${message}`);
    return {
      ...empty,
      owned,
      outcome: failure('adapter_error', `@hokusai/costs measurement failed: ${message}`, input),
      reason: 'collection_failed',
    };
  }
}
