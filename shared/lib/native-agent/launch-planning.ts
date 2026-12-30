import { bindStageAttempt } from '../stage-result.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { parseInvariantDocs, renderInvariantIndex } from '../invariant-index-renderer.ts';
import { randomUUID } from 'node:crypto';
import { dirname, join, relative, resolve } from 'node:path';
import type { AgentMessage, AgentTurn, Message } from './messages.ts';
import {
  budgetExhaustionFromLoop,
  budgetKindForStopReason,
  describeBudgetExhaustion,
  finalProviderErrorMessage,
  isBudgetStopReason,
} from './budget-exhaustion.ts';
import { resolveNativeStageTimeSplit } from './stage-time-split.ts';
import {
  buildBudgetExhaustionEnvelope,
  deleteStageFailureEnvelope,
  writeStageFailureEnvelope,
} from './stage-failure-envelope.ts';
import { snapshotPayloadsForFailure } from './payload-capture.ts';
import type { AgentContext, LoopBudget, WavemillLoopConfig } from './loop.ts';
import { runWavemillLoop } from './loop.ts';
import { createNativeModelsCollection } from './models.ts';
import {
  ProviderIdentityMismatchError,
  ProviderIdentityTracker,
} from './provider-identity.ts';
import { invalidateCertificationIdentity } from './certification/identity-invalidation.ts';
import { classifyProviderError } from './provider-error-classifier.ts';
import { DEFAULT_MAX_OUTPUT_TOKENS } from './output-limits.ts';
import {
  assertOpenRouterBalanceSufficient,
  capOpenRouterMaxTokensForBalance,
} from './openrouter-credits-guard.ts';
import {
  buildNativeProviderResolutionFailureMessage,
  getNativeProviderApiKey,
  resolveNativeAgentProviders,
  type ReadyNativeProviderEntry,
} from './providers.ts';
import { TranscriptWriter } from './transcript.ts';
import { isLinearWriter, parseTaskId } from '../task-identity.ts';
import { resolveWavemillToolPath } from './install-paths.ts';
import { SessionStreamWriter, resolveSessionEventStreamPath } from './session-stream.ts';
import { piRuntimeVersionsField } from './pi-runtime-version.ts';
import { captureToolDecisionsFromStream } from './tool-decision-capture.ts';
import type { SessionStreamConfig } from './loop.ts';
import { createReadOnlyTools, READ_ONLY_PATH_FIELDS } from './tools/read-only.ts';
import { createGitTools, gitAfterToolCall } from './tools/git.ts';
import { createArtifactTools } from './tools/artifacts.ts';
import { CODE_SEARCH_PATH_FIELDS, createCodeSearchTools } from './tools/code-search.ts';
import { createToolRegistry } from './tools/registry.ts';
import type { AgentTool } from './tools/pi-adapter.ts';
import type { ToolDescriptor, ToolMetadata, WavemillToolResult } from './tools/types.ts';
import {
  createLaunchMenuProvider,
  formatMenuDenials,
} from './tools/menu-resolver.ts';
import { inferCertificationSnapshotForPhase } from './tools/certification-snapshot.ts';
import { getNativeCodeSearchConfig, loadWavemillConfig } from '../config.ts';
import { loadNativePhasePrompt, registerAndRecordNativeProvenance } from './prompts.ts';
import { isTaskPacketContent } from '../task-packet-utils.ts';
import { createCleanupTracker, runCleanup, type CleanupReason } from './cleanup.ts';
import { updateStageResult, readStageResult, type StageExecutionUsage, type StageStatus } from '../stage-result.ts';
import { resolveStageExecutionTruth, type StageExecutionTruth } from '../executed-model-resolver.ts';
import { buildStageExecutionUsage, EMPTY_PROMPT_CACHE_SUMMARY, type LoopUsageSource } from './prompt-cache.ts';
import { reportPromptCacheHitRate } from './prompt-cache-detector.ts';
import {
  equivalentOpenRouterModelIds,
  type NormalizedPricing,
} from '../openrouter-catalog.ts';
import { getNativeAgentConfig, getNativeContextManagementConfig, getNativePayloadCaptureConfig } from '../config.ts';
import {
  isRepairablePlanValidationReason,
  resolveNativePlanningLimits,
  toLoopBudget,
  validateFinalPlanningArtifact,
  type PlanningFailureReason,
} from './planning-guards.ts';
import { loadPricingTable } from '../pricing/model-pricing.ts';
import { priceUsageUsd } from '../sdk-task-cost/price-overrides.ts';
import { launchTaskIdentity, buildAttemptId, nativeLaunchKind, newSessionRef, recordLaunch } from '../session-ownership.ts';
import { loopCostLimitUsd, resolveTaskSpendRemainder } from '../task-spend.ts';

const DEFAULT_HELPER_TIMEOUT_MS = 12 * 60 * 1000;
const HELPER_STDERR_TAIL_CHARS = 2000;

type HookState = 'working' | 'idle' | 'error';

interface PlanningOutcomeArtifacts {
  bounds: {
    maxTurns: number;
    maxToolCalls: number;
    maxModelTimeMs: number;
  };
  usage: StageExecutionUsage;
  promptRef: {
    id: string;
    version: string;
  };
}

export interface LaunchNativePlanningOptions {
  session: string;
  issue: string;
  slug: string;
  wtDir: string;
  repoDir: string;
  phase?: 'planning' | 'coding' | 'review';
  planDepth?: string;
  operatingMode?: string;
  branch?: string;
  baseBranch?: string;
  title?: string;
  issueContext?: string;
  linearIssue?: string;
  resolvedModel?: string;
  taskPacketPath?: string;
  routeOutputPath?: string;
  planPath?: string;
  approvalMarkerPath?: string;
  migrationMarkerPath?: string;
  hookPath?: string;
  providerEntries?: readonly ReadyNativeProviderEntry[];
  loopModelOverride?: WavemillLoopConfig['model'];
  registryMetadataOverride?: readonly ToolMetadata[];
  extraDescriptors?: readonly ToolDescriptor[];
  runTsxCommand?: (args: string[]) => string;
  onAwaitingUserStagePublished?: () => void | Promise<void>;
  signal?: AbortSignal;
}

function writeHookStatus(
  hookPath: string,
  state: HookState,
  event: string,
  detail: string,
  agent: string,
): void {
  const tmpPath = `${hookPath}.tmp.${process.pid}.${Date.now()}`;
  let base: Record<string, unknown> = {};
  if (existsSync(hookPath)) {
    try {
      base = JSON.parse(readFileSync(hookPath, 'utf-8')) as Record<string, unknown>;
    } catch {
      base = {};
    }
  }
  const payload = {
    ...base,
    state,
    event,
    agent,
    timestamp: Math.floor(Date.now() / 1000),
    ...(detail !== '' ? { detail } : {}),
  };
  mkdirSync(dirname(hookPath), { recursive: true });
  writeFileSync(tmpPath, `${JSON.stringify(payload)}\n`, 'utf-8');
  renameSync(tmpPath, hookPath);
}

function writeTextStatus(session: string, issue: string, text: string): void {
  if (!session || !issue) {
    return;
  }
  const statusPath = `/tmp/${session}-${issue}-status.txt`;
  try {
    writeFileSync(statusPath, `${text}\n`, 'utf-8');
  } catch {
    // The hook JSON is the source of truth; this plain text file is best-effort.
  }
}

function helperTimeoutMs(): number {
  const raw = process.env.WAVEMILL_NATIVE_PLANNING_HELPER_TIMEOUT_MS;
  if (!raw) {
    return DEFAULT_HELPER_TIMEOUT_MS;
  }
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_HELPER_TIMEOUT_MS;
}

function formatTsxCommand(args: string[]): string {
  return `npx tsx ${args.map((arg) => /\s/.test(arg) ? JSON.stringify(arg) : arg).join(' ')}`;
}

export function describeNativePlanningHelperFailure(error: unknown, args: string[], timeoutMs: number): Error {
  const err = error as Error & {
    code?: string;
    signal?: NodeJS.Signals;
    killed?: boolean;
    status?: number | null;
    stderr?: Buffer | string | null;
  };
  const command = formatTsxCommand(args);
  const message = err instanceof Error ? err.message : String(error);
  const timedOut = err.code === 'ETIMEDOUT'
    || err.signal === 'SIGTERM'
    || err.killed === true
    || /ETIMEDOUT|timed out/i.test(message);

  if (timedOut) {
    return new Error(`Native planning helper timed out after ${timeoutMs}ms: ${command}`);
  }

  const stderr = typeof err.stderr === 'string'
    ? err.stderr
    : Buffer.isBuffer(err.stderr)
      ? err.stderr.toString('utf-8')
      : '';
  const stderrTail = stderr.trim().slice(-HELPER_STDERR_TAIL_CHARS);
  const status = typeof err.status === 'number' ? `exit ${err.status}` : 'failed';
  const detail = stderrTail ? `: ${stderrTail}` : message ? `: ${message}` : '';
  return new Error(`Native planning helper ${status}: ${command}${detail}`);
}

function execTsx(repoDir: string, args: string[]): string {
  const timeoutMs = helperTimeoutMs();
  try {
    return execFileSync('npx', ['tsx', ...args], {
      cwd: repoDir,
      encoding: 'utf-8',
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: timeoutMs,
      killSignal: 'SIGTERM',
    });
  } catch (error) {
    throw describeNativePlanningHelperFailure(error, args, timeoutMs);
  }
}

function ensureTaskPacket(
  repoDir: string,
  issue: string,
  linearIssue: string | undefined,
  taskPacketPath: string,
  runTsxCommand: (args: string[]) => string,
): void {
  const existing = existsSync(taskPacketPath) ? readFileSync(taskPacketPath, 'utf-8') : '';
  if (existing.trim() !== '' && isTaskPacketContent(existing)) {
    return;
  }
  if (materializeTaskPacketFromSelectedTask(taskPacketPath)) {
    return;
  }

  const expandIssue = normalizeLinearIssueIdentifier(linearIssue) ?? normalizeLinearIssueIdentifier(issue);
  if (!expandIssue) {
    throw new Error(`Cannot expand task packet for invalid Linear issue identifier: ${issue}`);
  }

  runTsxCommand([
    resolveWavemillToolPath('expand-issue.ts'),
    expandIssue,
    '--output',
    taskPacketPath,
    '--repo-path',
    repoDir,
    // expand-issue.ts updates the Linear description by default; challengers
    // never write Linear (HOK-3115).
    ...(isLinearWriter(issue) ? [] : ['--no-update']),
  ]);
}

function materializeTaskPacketFromSelectedTask(taskPacketPath: string): boolean {
  const selectedTaskPath = join(dirname(taskPacketPath), 'selected-task.json');
  if (!existsSync(selectedTaskPath)) {
    return false;
  }

  let data: unknown;
  try {
    data = JSON.parse(readFileSync(selectedTaskPath, 'utf-8')) as unknown;
  } catch {
    return false;
  }

  if (!data || typeof data !== 'object') {
    return false;
  }

  const record = data as Record<string, unknown>;
  const title = typeof record.title === 'string' ? record.title.trim() : '';
  const description = typeof record.description === 'string' ? record.description.trim() : '';
  const content = [title, description].filter((part) => part.length > 0).join('\n\n').trim();
  if (content === '' || !isTaskPacketContent(content)) {
    return false;
  }

  atomicWriteText(taskPacketPath, content);
  return true;
}

function normalizeLinearIssueIdentifier(issue: string | undefined): string | null {
  const trimmed = issue?.trim();
  if (!trimmed) {
    return null;
  }
  return parseTaskId(trimmed)?.linearId ?? null;
}

function routeTaskPacket(
  taskPacketPath: string,
  routeOutputPath: string,
  repoDir: string,
  runTsxCommand: (args: string[]) => string,
): void {
  runTsxCommand([
    resolveWavemillToolPath('route-task.ts'),
    '--json',
    '--file',
    taskPacketPath,
    '--output',
    routeOutputPath,
    '--repo-dir',
    repoDir,
    '--source',
    'expanded',
    '--input-kind',
    'task-packet',
  ]);
}

function maybeWriteMigrationMarker(taskPacketPath: string, migrationMarkerPath: string): void {
  const packet = readFileSync(taskPacketPath, 'utf-8');
  if (/\b(alembic|migration|schema)\b/i.test(packet)) {
    writeFileSync(migrationMarkerPath, '', 'utf-8');
  } else if (existsSync(migrationMarkerPath)) {
    rmSync(migrationMarkerPath, { force: true });
  }
}

function buildUserPrompt(options: {
  slug: string;
  title?: string;
  issue: string;
  planDepth: string;
  operatingMode: string;
  branch?: string;
  baseBranch?: string;
  issueContext?: string;
  taskPacket: string;
}): string {
  return [
    `Issue: ${options.issue}`,
    `Slug: ${options.slug}`,
    `Title: ${options.title || options.issue}`,
    `Plan depth: ${options.planDepth}`,
    `Operating mode: ${options.operatingMode}`,
    `Branch: ${options.branch || ''}`,
    `Base branch: ${options.baseBranch || ''}`,
    '',
    'Produce the planning artifact as final markdown only.',
    'The final response will be written directly to features/<slug>/plan.md.',
    'Include a "## Release Readiness" section.',
    'Use read-only tools only.',
    '',
    options.issueContext ? `Issue Context:\n${options.issueContext.trim()}\n` : '',
    'Task Packet:',
    options.taskPacket.trim(),
  ].filter(Boolean).join('\n');
}

function findFinalAssistantText(messages: AgentMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if ((message as { role?: string }).role !== 'assistant') {
      continue;
    }
    const content = ((message as AgentTurn).content ?? [])
      .filter((part) => part.type === 'text')
      .map((part) => part.text)
      .join('')
      .trim();
    if (content !== '') {
      return content;
    }
  }
  return '';
}

function providerErrorPrefix(result: { providerError?: { kind: string } }, errorMessage: string): string {
  return result.providerError?.kind ?? classifyProviderError(errorMessage).kind;
}

function atomicWriteText(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmpPath = `${path}.${randomUUID()}.tmp`;
  writeFileSync(tmpPath, content.endsWith('\n') ? content : `${content}\n`, 'utf-8');
  renameSync(tmpPath, path);
}

function clearApprovalMarkerCreatedDuringPlanning(approvalMarkerPath: string): void {
  rmSync(approvalMarkerPath, { force: true });
}

function clearRejectedPlanningArtifacts(planPath: string, approvalMarkerPath: string): void {
  rmSync(planPath, { force: true });
  rmSync(approvalMarkerPath, { force: true });
}

function defaultHookPath(session: string, issue: string): string {
  return `/tmp/wavemill-${session}-${issue}.hook`;
}

function canonicalNativeModelIds(modelId: string | undefined): Set<string> {
  const trimmed = modelId?.trim();
  if (!trimmed) {
    return new Set();
  }

  return new Set(equivalentOpenRouterModelIds(trimmed));
}

function selectReadyProvider(
  providerEntries: readonly ReadyNativeProviderEntry[],
  resolvedModel: string | undefined,
): ReadyNativeProviderEntry | undefined {
  const requestedIds = canonicalNativeModelIds(resolvedModel);
  if (requestedIds.size === 0) {
    return providerEntries[0];
  }

  return providerEntries.find((entry) => {
    const entryIds = canonicalNativeModelIds(entry.modelId);
    if (entry.model.name) {
      for (const id of canonicalNativeModelIds(entry.model.name)) {
        entryIds.add(id);
      }
    }
    return [...requestedIds].some((id) => entryIds.has(id));
  });
}

function formatReadyProviderList(providerEntries: readonly ReadyNativeProviderEntry[]): string {
  if (providerEntries.length === 0) {
    return 'none';
  }
  return providerEntries
    .map((entry) => `${entry.providerName}:${entry.modelId}`)
    .join(', ');
}

function normalizedPricingFromModel(model: WavemillLoopConfig['model']): NormalizedPricing {
  const cost = (model as { cost?: { input?: unknown; output?: unknown } }).cost;
  const inputPerMTok = typeof cost?.input === 'number' && Number.isFinite(cost.input) && cost.input > 0
    ? cost.input
    : null;
  const outputPerMTok = typeof cost?.output === 'number' && Number.isFinite(cost.output) && cost.output > 0
    ? cost.output
    : null;
  return { inputPerMTok, outputPerMTok };
}

function cleanupReasonForStopReason(stopReason: string): CleanupReason | null {
  if (stopReason === 'aborted') {
    return 'aborted';
  }
  if (budgetKindForStopReason(stopReason) === 'model_time') {
    return 'timeout';
  }
  return null;
}

/** Non-budget loop stops that reject planning before approval. */
const NON_BUDGET_PLANNING_FAILURE_STOPS: ReadonlySet<string> = new Set(['tool_stagnation', 'aborted', 'error']);

/**
 * The eval-visible planning terminal reason for a loop stop. Every budget stop
 * (`isBudgetStopReason`, HOK-3362) rejects planning and passes its stop reason
 * through unchanged; the budget fact itself rides on the stage result and the
 * planning envelope, not on a separate planning kind.
 */
function planningFailureReasonForStopReason(stopReason: string): PlanningFailureReason | null {
  return isBudgetStopReason(stopReason) || NON_BUDGET_PLANNING_FAILURE_STOPS.has(stopReason)
    ? stopReason as PlanningFailureReason
    : null;
}

function buildPlanningOutcomeArtifacts(input: {
  repoDir: string;
  modelId: string;
  providerRoute: string;
  planningLimits: ReturnType<typeof resolveNativePlanningLimits>;
  result: LoopUsageSource & { modelTimeMs?: number };
  promptRef: { id: string; version: string };
}): PlanningOutcomeArtifacts {
  const cache = input.result.promptCache ?? EMPTY_PROMPT_CACHE_SUMMARY;
  let totalCostUsd: number | undefined;
  try {
    const pricing = loadPricingTable(input.repoDir)[input.modelId];
    if (pricing) {
      totalCostUsd = priceUsageUsd(pricing, {
        inputTokens: input.result.totalInputTokens,
        outputTokens: input.result.totalOutputTokens,
        cacheCreationTokens: cache.cacheWriteTokens,
        cacheReadTokens: cache.cacheReadTokens,
      }) ?? undefined;
    }
  } catch {
    totalCostUsd = undefined;
  }

  return {
    bounds: {
      maxTurns: input.planningLimits.maxTurns,
      maxToolCalls: input.planningLimits.maxToolCalls,
      maxModelTimeMs: input.planningLimits.maxModelTimeMs,
    },
    usage: {
      ...buildStageExecutionUsage(input.result, input.providerRoute, { totalCostUsd }),
      ...(typeof input.result.modelTimeMs === 'number' && Number.isFinite(input.result.modelTimeMs)
        ? { modelTimeMs: input.result.modelTimeMs }
        : {}),
    },
    promptRef: {
      id: input.promptRef.id,
      version: input.promptRef.version,
    },
  };
}

// HOK-3129: structural guidance for a bounded repair turn. Each entry is a
// one-sentence instruction that quotes the validator reason verbatim; nothing
// here steers plan *content* — only the surface shape the validator rejected.
const PLAN_REPAIR_INSTRUCTIONS: Record<string, string> = {
  missing_title:
    'Re-emit the full plan, unchanged in content, with exactly one top-level `# <title>` heading on the first non-empty line.',
  missing_release_readiness:
    'Re-emit the full plan, unchanged in content, with a `## Release Readiness` section that lists `**database_change_risk**`, `**env_changes**`, `**config_changes**`, and `**manual_steps**` as bulleted items.',
  missing_release_readiness_database_change_risk:
    'Re-emit the full plan, unchanged in content, and add a `- **database_change_risk**: <value>` bullet under the `## Release Readiness` section.',
  missing_release_readiness_env_changes:
    'Re-emit the full plan, unchanged in content, and add a `- **env_changes**: <value>` bullet under the `## Release Readiness` section.',
  missing_release_readiness_config_changes:
    'Re-emit the full plan, unchanged in content, and add a `- **config_changes**: <value>` bullet under the `## Release Readiness` section.',
  missing_release_readiness_manual_steps:
    'Re-emit the full plan, unchanged in content, and add a `- **manual_steps**: <value>` bullet under the `## Release Readiness` section.',
  missing_actionable_structure:
    'Re-emit the full plan, unchanged in content, with at least one `## Phase` / `## Plan` / `## Steps` section and at least one bulleted list item under it.',
};

function buildRepairPrompt(reason: string): string {
  const guidance = PLAN_REPAIR_INSTRUCTIONS[reason]
    ?? 'Re-emit the full plan, unchanged in content, with the structural requirement above satisfied.';
  return [
    `Your previous plan was rejected by the planning-artifact validator for the reason: "${reason}".`,
    guidance,
    'Return only the corrected plan text. Do not include any apology, commentary, or control tokens.',
  ].join('\n');
}

function makeTranscriptPath(repoDir: string, session: string, issue: string): string {
  const safeIssue = issue.replace(/[^A-Za-z0-9._-]+/g, '-');
  const baseDir = process.env.WAVEMILL_RUN_DIR
    ? join(process.env.WAVEMILL_RUN_DIR, 'native-sessions')
    : join(repoDir, '.wavemill', 'runs', session, 'native-sessions');
  mkdirSync(baseDir, { recursive: true });
  return join(baseDir, `planning-${safeIssue}.jsonl`);
}

/**
 * HOK-3498: the executed-model record for any planning exit. Identity comes
 * from the one resolver over the owned native session stream; the launcher
 * contributes only descriptive facts (Pi runtime versions) and the failure
 * text, which belongs on `failureReason` — never in the evidence.
 */
async function planningExecutionTruth(input: {
  featureDir: string;
  wtDir: string;
  repoDir: string;
  branch?: string;
  status: StageStatus;
  model: string;
  intendedModel: string;
}): Promise<StageExecutionTruth> {
  const existing = await readStageResult({ featureDir: input.featureDir, stage: 'planning' });
  return resolveStageExecutionTruth({
    featureDir: input.featureDir,
    stage: 'planning',
    status: input.status,
    worktreePath: input.wtDir,
    branchName: input.branch,
    repoDir: input.repoDir,
    existing,
    agentHint: 'native',
    flags: { model: input.model, 'intended-model': input.intendedModel },
    evidenceFacts: piRuntimeVersionsField(),
  });
}

export async function launchNativePlanning(options: LaunchNativePlanningOptions): Promise<{
  planPath: string;
  approvalMarkerPath: string;
  hookPath: string;
  provider: string;
  model: string;
  stopReason: string;
  transcriptPath: string;
}> {
  const phase = options.phase ?? 'planning';
  assert.equal(phase, 'planning', 'launchNativePlanning only supports the planning phase');

  const featureDir = join(options.wtDir, 'features', options.slug);
  const taskPacketPath = options.taskPacketPath ?? join(featureDir, 'task-packet.md');
  const routeOutputPath = options.routeOutputPath ?? join(featureDir, '.post-expansion-route.json');
  const planPath = options.planPath ?? join(featureDir, 'plan.md');
  const approvalMarkerPath = options.approvalMarkerPath ?? join(featureDir, '.plan-approved');
  const migrationMarkerPath = options.migrationMarkerPath ?? join(featureDir, '.migration-detected');
  const hookPath = options.hookPath ?? defaultHookPath(options.session, options.issue);
  const planDepth = options.planDepth ?? 'light';
  const operatingMode = options.operatingMode ?? 'normal';
  const runTsxCommand = options.runTsxCommand ?? ((args: string[]) => execTsx(options.repoDir, args));

  writeHookStatus(hookPath, 'working', 'launch_native_planning', options.loopModelOverride?.name ?? 'native', 'native');

  // Generate the invariant index into the worktree before starting the agent.
  try {
    const invariantDir = join(options.repoDir, 'docs', 'invariants');
    const entries = parseInvariantDocs(invariantDir);
    const rendered = renderInvariantIndex(entries);
    const outputDir = join(options.wtDir, '.wavemill', 'context');
    mkdirSync(outputDir, { recursive: true });
    writeFileSync(join(outputDir, 'invariant-index.md'), rendered, 'utf-8');
  } catch (err) {
    throw new Error(`invariant-index generation failed: ${err instanceof Error ? err.message : err}`);
  }

  try {
    mkdirSync(featureDir, { recursive: true });
    // HOK-3362: a prior attempt's budget envelope must not classify this run.
    deleteStageFailureEnvelope(featureDir, 'planning');
    writeHookStatus(hookPath, 'working', 'prepare_task_packet', taskPacketPath, 'native');
    ensureTaskPacket(options.repoDir, options.issue, options.linearIssue, taskPacketPath, runTsxCommand);
    writeHookStatus(hookPath, 'working', 'route_task_packet', routeOutputPath, 'native');
    routeTaskPacket(taskPacketPath, routeOutputPath, options.repoDir, runTsxCommand);
    maybeWriteMigrationMarker(taskPacketPath, migrationMarkerPath);

    const readOnlyDescriptors = createReadOnlyTools(options.wtDir);
    const searchTextDescriptor = readOnlyDescriptors.find(
      (d) => d.metadata.name === 'search_text',
    );
    const codeSearchConfig = getNativeCodeSearchConfig(options.repoDir);
    const codeSearchDescriptors = codeSearchConfig.enabled
      ? createCodeSearchTools({
          config: codeSearchConfig,
          worktreePath: options.wtDir,
          ...(searchTextDescriptor
            ? { searchTextExecutor: searchTextDescriptor.execute as Parameters<typeof createCodeSearchTools>[0]['searchTextExecutor'] }
            : {}),
        })
      : [];
    const descriptors = [
      ...readOnlyDescriptors,
      ...createGitTools(options.wtDir),
      ...createArtifactTools(options.wtDir),
      ...codeSearchDescriptors,
      ...(options.extraDescriptors ?? []),
    ];
    const registry = createToolRegistry(descriptors);
    const registryMetadata = options.registryMetadataOverride ?? registry.list();

    const providerEntries = options.providerEntries
      ?? resolveNativeAgentProviders(options.repoDir, { phase: 'planning' });
    const readyProviders = providerEntries.filter(
      (entry): entry is ReadyNativeProviderEntry => entry.status === 'ready',
    );
    const readyProvider = selectReadyProvider(readyProviders, options.resolvedModel);

    if (options.resolvedModel?.trim() && readyProviders.length > 0 && !readyProvider && !options.loopModelOverride) {
      throw new Error(
        `Native planning requested model "${options.resolvedModel.trim()}", but no ready native provider matched it. `
        + `Ready providers: ${formatReadyProviderList(readyProviders)}. `
        + 'Run wavemill native-agent models report --json to inspect current artifact eligibility.',
      );
    }

    if (!readyProvider && !options.loopModelOverride) {
      throw new Error(buildNativeProviderResolutionFailureMessage('planning', providerEntries));
    }

    const taskPacket = readFileSync(taskPacketPath, 'utf-8');
    const { content: systemPrompt, promptRef } = loadNativePhasePrompt(options.repoDir, {
      // Only phase-allowed tools are callable; the policy layer denies the rest.
      tools: registryMetadata.filter((meta) => meta.allowedPhases.includes('planning')),
      phase: 'planning',
    });
    const apiKey = readyProvider ? getNativeProviderApiKey(readyProvider) : undefined;
    // HOK-3162: Models owns auth injection via the collection's AuthContext,
    // so model.headers no longer carries an Authorization: Bearer header.
    const model = options.loopModelOverride ?? {
      ...readyProvider!.model,
      headers: { ...(readyProvider!.model.headers ?? {}) },
    };
    const nativeModels = !options.loopModelOverride && readyProvider && apiKey
      ? createNativeModelsCollection({
        env: {
          [readyProvider.apiKeyEnv]: apiKey,
          OPENAI_API_KEY: readyProvider.providerName === 'openai'
            ? apiKey
            : process.env.OPENAI_API_KEY,
          OPENROUTER_API_KEY: readyProvider.providerName === 'openrouter'
            ? apiKey
            : process.env.OPENROUTER_API_KEY,
        },
        repoDir: options.repoDir,
      })
      : undefined;
    const modelName = model.name ?? model.id;
    const requestedModelName = options.resolvedModel?.trim() || modelName;
    // HOK-3143: shared across the main planning run and the one bounded repair
    // continuation, so distinctReportedModels covers both.
    const providerIdentityTracker = new ProviderIdentityTracker();
    const providerIdentityExpectation = options.loopModelOverride
      ? undefined
      : readyProvider?.certifiedIdentity;
    const providerIdentityConfig = providerIdentityExpectation
      ? {
        expectation: providerIdentityExpectation,
        tracker: providerIdentityTracker,
        onMismatch: async (error: ProviderIdentityMismatchError) => {
          if (!providerIdentityExpectation.certificationPath) return;
          invalidateCertificationIdentity({
            artifactPath: providerIdentityExpectation.certificationPath,
            expectedModel: error.expectedModel,
            observedModel: error.reportedModel ?? '(absent)',
            requestedWireId: error.requestedWireId,
            source: 'runtime',
            phase: 'planning',
            session: options.session,
            issue: options.issue,
          });
        },
      }
      : undefined;
    const transcriptPath = makeTranscriptPath(options.repoDir, options.session, options.issue);
    // HOK-3447: every launch is its own attempt (see launch-coding.ts). The
    // token keeps the id recognizable and parseable (`…-<token>-planning-…`)
    // while making two launches in the same second distinct.
    const launchToken = newSessionRef();
    const planningNativeSessionId = `${options.session}-${launchToken}-planning-${options.issue}`;
    const launchedAt = new Date();
    const launchKind = nativeLaunchKind();
    const transcriptWriter = new TranscriptWriter({
      sessionId: planningNativeSessionId,
      model: modelName,
      api: model.api,
      provider: model.provider,
      worktreePath: options.wtDir,
      gitBranch: options.branch,
      path: transcriptPath,
    });

    // Construct session stream configuration
    // HOK-3328: own the transcript's session before the loop starts.
    const ownership = recordLaunch(featureDir, {
      taskIdentity: launchTaskIdentity(options.repoDir, options.issue),
      sessionRef: planningNativeSessionId,
      harness: 'native',
      kind: launchKind,
      stage: 'planning',
      model: modelName,
      launchedAt,
      attemptId: buildAttemptId(launchKind, null, launchedAt, launchToken),
      cwd: options.wtDir,
    });
    if (ownership?.attemptRef) await bindStageAttempt(featureDir, 'planning', ownership.attemptRef);
    const eventStreamPath = resolveSessionEventStreamPath(planningNativeSessionId, options.repoDir);
    const sessionStreamConfig: SessionStreamConfig = {
      sessionId: planningNativeSessionId,
      traceId: options.session,
      phase: 'planning',
      eventStreamPath,
      repoDir: options.repoDir,
      initialConfigDigest: `model:${model.provider}:${modelName}`,
    };

    registerAndRecordNativeProvenance({
      sessionId: options.session,
      phase: 'planning',
      provider: model.provider,
      model: modelName,
      api: model.api,
      tools: registryMetadata.map((meta) => ({ name: meta.name, class: meta.class })),
      promptRef,
      repoDir: options.repoDir,
    });

    writeHookStatus(hookPath, 'working', 'run_native_model', modelName, 'native');

    const cleanupTracker = createCleanupTracker();
    const planningLimits = resolveNativePlanningLimits(getNativeAgentConfig(options.repoDir).planning);
    const menuLaunchProvider = createLaunchMenuProvider({
      phase: 'planning',
      config: loadWavemillConfig(options.repoDir),
      certification: inferCertificationSnapshotForPhase({
        phase: 'planning',
        readyProviderPresent: Boolean(readyProvider),
        loopModelOverridePresent: Boolean(options.loopModelOverride),
      }),
      descriptors,
    });
    if (menuLaunchProvider.initialMenu.denials.length > 0) {
      const formatted = formatMenuDenials(menuLaunchProvider.initialMenu.denials);
      if (formatted) {
        console.warn(`[native-planning] menu denials:\n${formatted}`);
      }
    }
    const context: AgentContext = {
      systemPrompt,
      messages: [{
        role: 'user',
        content: buildUserPrompt({
          slug: options.slug,
          title: options.title,
          issue: options.issue,
          planDepth,
          operatingMode,
          branch: options.branch,
          baseBranch: options.baseBranch,
          issueContext: options.issueContext,
          taskPacket,
        }),
        timestamp: 0,
      }],
      tools: menuLaunchProvider.providerToolsForContext as AgentTool<unknown, unknown>[],
    };
    const pricing = normalizedPricingFromModel(model);
    // HOK-3492: one task spend limit — the recorded budget minus prior owned spend.
    const taskSpend = await resolveTaskSpendRemainder({
      repoDir: options.repoDir,
      worktreePath: options.wtDir,
      featureDir,
      issueId: options.issue,
      slug: options.slug,
      branchName: options.branch,
      modelId: modelName,
      ...(pricing.inputPerMTok !== null && pricing.outputPerMTok !== null
        ? { modelPricing: { inputCostPerMTok: pricing.inputPerMTok, outputCostPerMTok: pricing.outputPerMTok } }
        : {}),
    });
    const taskSpendLimitUsd = loopCostLimitUsd(taskSpend);
    const effectiveMaxTokens = model.provider === 'openrouter' && !options.loopModelOverride
      ? capOpenRouterMaxTokensForBalance({
        requestedMaxTokens: DEFAULT_MAX_OUTPUT_TOKENS,
        pricing,
        repoDir: options.repoDir,
      }) ?? DEFAULT_MAX_OUTPUT_TOKENS
      : DEFAULT_MAX_OUTPUT_TOKENS;
    if (model.provider === 'openrouter' && !options.loopModelOverride) {
      assertOpenRouterBalanceSufficient({
        repoDir: options.repoDir,
        model: modelName,
        pricing,
        reservedOutputTokens: effectiveMaxTokens,
      });
    }

    const planningToolPolicy = {
      phase: 'planning' as const,
      worktreePath: options.wtDir,
      registry: registryMetadata,
      config: {
        pathFieldsByTool: {
          ...READ_ONLY_PATH_FIELDS,
          ...(codeSearchConfig.enabled ? CODE_SEARCH_PATH_FIELDS : {}),
        },
      },
    };

    // HOK-3492: the budget the loop enforces is also the budget its fact names.
    const planningBudget: LoopBudget = {
      ...toLoopBudget(planningLimits),
      ...(taskSpendLimitUsd !== undefined ? { maxCostUsd: taskSpendLimitUsd } : {}),
    };

    const planningLoopConfig: WavemillLoopConfig = {
      model,
      ...(nativeModels ? { models: nativeModels } : {}),
      context,
      maxTokens: effectiveMaxTokens,
      contextManagement: getNativeContextManagementConfig(options.repoDir),
      payloadCapture: { featureDir, stage: 'planning', ...getNativePayloadCaptureConfig(options.repoDir) },
      convertToLlm: (messages) => messages as unknown as Message[],
      afterToolCall: gitAfterToolCall,
      signal: options.signal,
      promptSizeLog: options.repoDir ? {
        repoDir: options.repoDir,
        stage: 'planning',
        session: options.session,
        issue: options.issue,
      } : undefined,
      toolPolicy: planningToolPolicy,
      onEvent: (event) => {
        transcriptWriter.handleEvent(event);
      },
      sessionStreamConfig,
      menuProvider: menuLaunchProvider.menuProvider,
      budget: planningBudget,
      ...(taskSpend?.pricing ? { modelPricing: taskSpend.pricing } : {}),
      terminalSynthesis: {
        prompt: [
          'Stop investigating. This is your reserved terminal synthesis turn.',
          'Using only the evidence already gathered, return the complete implementation plan as Markdown now.',
          'Follow the planning output requirements already provided and state unresolved questions explicitly.',
          'Do not call tools or narrate your process.',
        ].join(' '),
      },
      ...(providerIdentityConfig ? { providerIdentity: providerIdentityConfig } : {}),
    };
    const result = await runWavemillLoop(planningLoopConfig);
    const planningOutcomeArtifacts = buildPlanningOutcomeArtifacts({
      repoDir: options.repoDir,
      modelId: modelName,
      providerRoute: model.provider,
      planningLimits,
      result,
      promptRef,
    });
    reportPromptCacheHitRate({
      repoDir: options.repoDir,
      stage: 'planning',
      model: modelName,
      usage: planningOutcomeArtifacts.usage,
    });
    // HOK-3129: a plan written in one assistant turn with zero tool calls is a
    // quality signal — the model never read the repo. Observed on HOK-3125_c
    // (Gemini returned 8.6 KB in one turn and only lacked an H1). Carry this
    // on both success and failure artifacts so eval attribution can see it.
    const zeroToolCallPlan = result.turnsCompleted <= 1 && result.toolCallsExecuted === 0;

    const cleanupReason = cleanupReasonForStopReason(result.stopReason);
    let cleanupPatch: Record<string, unknown> = {};
    if (cleanupReason) {
      const cleanupReport = await runCleanup(cleanupTracker, {
        worktreePath: options.wtDir,
        reason: cleanupReason,
      });
      cleanupPatch = {
        finalTreeState: cleanupReport.finalTreeState,
        cleanupDecision: cleanupReport.cleanupDecision,
        cleanupReport,
      };
    }

    const stopFailureReason = planningFailureReasonForStopReason(result.stopReason);
    if (stopFailureReason) {
      // Stop reason before error text (HOK-3362): a budget stop records the one
      // budget fact; only an `error` stop is read for a provider failure.
      const budgetExhausted = budgetExhaustionFromLoop(result, planningBudget, { transcriptPath });
      const providerError = result.stopReason === 'error'
        ? finalProviderErrorMessage(result)
        : '';
      const providerFailureReason = providerError
        ? `${providerErrorPrefix(result, providerError)}: ${providerError}`
        : '';
      const planningTimeSplit = budgetExhausted
        ? resolveNativeStageTimeSplit(budgetExhausted, { featureDir, repoDir: options.repoDir })
        : null;
      const budgetDescription = budgetExhausted ? describeBudgetExhaustion('planning', budgetExhausted, planningTimeSplit) : '';
      if (budgetExhausted) {
        try {
          writeStageFailureEnvelope(featureDir, buildBudgetExhaustionEnvelope({
            stage: 'planning',
            fact: budgetExhausted,
            provider: String(model.provider),
            model: modelName,
            requestedModel: requestedModelName,
            agent: `native-${String(model.provider)}`,
            transcriptPath,
            timeSplit: planningTimeSplit,
            payloadCaptureDir: snapshotPayloadsForFailure(
              featureDir,
              'planning',
              transcriptPath.replace(/\.jsonl$/, '.native-payloads'),
            ),
          }));
        } catch (error) {
          console.warn(`Failed to write planning budget envelope: ${(error as Error).message}`);
        }
      }
      clearRejectedPlanningArtifacts(planPath, approvalMarkerPath);
      const failureStatus: StageStatus = stopFailureReason === 'aborted' ? 'aborted' : 'failed';
      const truth = await planningExecutionTruth({
        featureDir,
        wtDir: options.wtDir,
        repoDir: options.repoDir,
        branch: options.branch,
        status: failureStatus,
        model: modelName,
        intendedModel: requestedModelName,
      });
      await updateStageResult(featureDir, 'planning', {
        status: failureStatus,
        finishedAt: new Date().toISOString(),
        agent: 'native',
        model: modelName,
        intendedModel: truth.intendedModel,
        executedModel: truth.executedModel,
        executionEvidence: truth.executionEvidence,
        modelAttributionEligible: truth.modelAttributionEligible,
        ...(truth.modelAttributionIneligibleReason
          ? { modelAttributionIneligibleReason: truth.modelAttributionIneligibleReason }
          : {}),
        notes: budgetDescription
          ? `Native planning failed: ${budgetDescription}`
          : `Native planning rejected before approval: ${stopFailureReason}.`,
        artifacts: {
          type: 'planning',
          taskPacketFile: relative(options.wtDir, taskPacketPath),
          transcriptFile: transcriptPath,
          ...planningOutcomeArtifacts,
          planArtifactValid: false,
          approvalReady: false,
          zeroToolCallPlan,
        },
        failureReason: providerFailureReason || stopFailureReason,
        ...(budgetExhausted ? { budgetExhausted } : {}),
        ...cleanupPatch,
      });
      throw new Error(providerFailureReason
        ? `Native planning failed: ${providerFailureReason}`
        : budgetDescription || `Native planning rejected before approval: ${stopFailureReason}`);
    }

    const rawFinalText = findFinalAssistantText(result.messages);
    if (rawFinalText.trim() === '') {
      const providerError = finalProviderErrorMessage(result);
      clearRejectedPlanningArtifacts(planPath, approvalMarkerPath);
      const truth = await planningExecutionTruth({
        featureDir,
        wtDir: options.wtDir,
        repoDir: options.repoDir,
        branch: options.branch,
        status: 'failed',
        model: modelName,
        intendedModel: requestedModelName,
      });
      await updateStageResult(featureDir, 'planning', {
        status: 'failed',
        finishedAt: new Date().toISOString(),
        agent: 'native',
        model: modelName,
        intendedModel: truth.intendedModel,
        executedModel: truth.executedModel,
        executionEvidence: truth.executionEvidence,
        modelAttributionEligible: truth.modelAttributionEligible,
        ...(truth.modelAttributionIneligibleReason
          ? { modelAttributionIneligibleReason: truth.modelAttributionIneligibleReason }
          : {}),
        notes: providerError
          ? `Native planning failed: ${providerError}`
          : `Native planning completed without a final plan (stopReason=${result.stopReason})`,
        artifacts: {
          type: 'planning',
          taskPacketFile: relative(options.wtDir, taskPacketPath),
          transcriptFile: transcriptPath,
          ...planningOutcomeArtifacts,
          planArtifactValid: false,
          approvalReady: false,
          zeroToolCallPlan,
        },
        failureReason: providerError ? 'error' : 'empty_final_plan',
      });
      throw new Error(providerError
        ? `Native planning failed: ${providerErrorPrefix(result, providerError)}: ${providerError}`
        : `Native planning completed without a final plan (stopReason=${result.stopReason})`);
    }
    let validation = validateFinalPlanningArtifact(rawFinalText);
    let finalText = rawFinalText;
    let repairAttempted = false;

    // HOK-3129: format-only validator rejections get exactly one bounded
    // repair turn that quotes the validator reason verbatim. HOK-3125_c lost
    // its plan comparison because an 8.6 KB Gemini plan opened with `##`
    // instead of `#`; a mechanical repair prompt would have rescued it.
    if (!validation.valid && isRepairablePlanValidationReason(validation.reason)) {
      repairAttempted = true;
      writeHookStatus(hookPath, 'working', 'repair_native_plan', validation.reason ?? 'invalid', 'native');
      // Thread one bounded repair user turn onto the existing context. The
      // prompt quotes the model's previous output verbatim so the model has
      // the content to re-emit without re-running the loop's full history
      // or forging an AgentTurn envelope the loop would reject.
      const repairPrompt = [
        buildRepairPrompt(validation.reason!),
        '',
        'Previous plan (to re-emit with the structural requirement satisfied):',
        '```',
        rawFinalText,
        '```',
      ].join('\n');
      const repairMessages = [
        ...context.messages,
        { role: 'user' as const, content: repairPrompt, timestamp: 0 },
      ];
      const repairContext: AgentContext = { ...context, messages: repairMessages };
      const repairResult = await runWavemillLoop({
        ...planningLoopConfig,
        context: repairContext,
        // Repair retains its existing separate loop budget and telemetry scope.
        promptSizeLog: undefined,
      });
      const repairText = findFinalAssistantText(repairResult.messages);
      if (repairText.trim() !== '') {
        const repairValidation = validateFinalPlanningArtifact(repairText);
        validation = repairValidation;
        if (repairValidation.valid) {
          finalText = repairText;
        }
      }
    }

    if (!validation.valid) {
      clearRejectedPlanningArtifacts(planPath, approvalMarkerPath);
      const truth = await planningExecutionTruth({
        featureDir,
        wtDir: options.wtDir,
        repoDir: options.repoDir,
        branch: options.branch,
        status: 'failed',
        model: modelName,
        intendedModel: requestedModelName,
      });
      await updateStageResult(featureDir, 'planning', {
        status: 'failed',
        finishedAt: new Date().toISOString(),
        agent: 'native',
        model: modelName,
        intendedModel: truth.intendedModel,
        executedModel: truth.executedModel,
        executionEvidence: truth.executionEvidence,
        modelAttributionEligible: truth.modelAttributionEligible,
        ...(truth.modelAttributionIneligibleReason
          ? { modelAttributionIneligibleReason: truth.modelAttributionIneligibleReason }
          : {}),
        notes: `Native planning final artifact rejected: ${validation.reason ?? 'invalid'}.`,
        artifacts: {
          type: 'planning',
          taskPacketFile: relative(options.wtDir, taskPacketPath),
          transcriptFile: transcriptPath,
          validationError: validation.reason ?? 'invalid',
          ...planningOutcomeArtifacts,
          planArtifactValid: false,
          approvalReady: false,
          repairAttempted,
          zeroToolCallPlan,
        },
        failureReason: 'invalid_final_plan',
      });
      throw new Error(`Native planning final artifact rejected: ${validation.reason ?? 'invalid'}`);
    }

    clearApprovalMarkerCreatedDuringPlanning(approvalMarkerPath);
    atomicWriteText(planPath, finalText);
    // HOK-3498: the success exit records the same one resolver-derived
    // executed-model block as every failure exit. `awaiting_user` keeps the
    // stage attribution-ineligible (`stage_not_completed`) until approval.
    const truth = await planningExecutionTruth({
      featureDir,
      wtDir: options.wtDir,
      repoDir: options.repoDir,
      branch: options.branch,
      status: 'awaiting_user',
      model: modelName,
      intendedModel: requestedModelName,
    });
    await updateStageResult(featureDir, 'planning', {
      status: 'awaiting_user',
      finishedAt: null,
      agent: 'native',
      model: modelName,
      intendedModel: truth.intendedModel,
      executedModel: truth.executedModel,
      executionEvidence: truth.executionEvidence,
      modelAttributionEligible: truth.modelAttributionEligible,
      ...(truth.modelAttributionIneligibleReason
        ? { modelAttributionIneligibleReason: truth.modelAttributionIneligibleReason }
        : {}),
      notes: 'Native planning ready for approval',
      artifacts: {
        type: 'planning',
        planFile: relative(options.wtDir, planPath),
        taskPacketFile: relative(options.wtDir, taskPacketPath),
        ...planningOutcomeArtifacts,
        planArtifactValid: true,
        approvalReady: true,
        repairAttempted,
        zeroToolCallPlan,
      },
      failureReason: null,
    });
    await options.onAwaitingUserStagePublished?.();
    writeHookStatus(hookPath, 'idle', 'process_exit', 'planning_awaiting_user', 'native');
    writeTextStatus(options.session, options.issue, 'awaiting plan approval');

    // Project the canonical event stream into the tool-decision corpus (HOK-2076).
    // Best-effort; capture failures never alter agent behavior.
    try {
      const capture = captureToolDecisionsFromStream({
        eventStreamPath,
        repoDir: options.repoDir,
        provider: model.provider,
      });
      if (!capture.ok) {
        console.warn(`tool-decision capture skipped: ${capture.reason ?? 'unknown'}`);
      }
    } catch (error) {
      console.warn(`tool-decision capture failed: ${(error as Error).message}`);
    }

    return {
      planPath,
      approvalMarkerPath,
      hookPath,
      provider: model.provider,
      model: modelName,
      stopReason: result.stopReason,
      transcriptPath,
    };
  } catch (err) {
    if (err instanceof ProviderIdentityMismatchError) {
      // HOK-3143: record provider_substitution so eval attribution and the
      // monitor can route the next launch around the invalidated certificate.
      try {
        await updateStageResult(featureDir, 'planning', {
          status: 'failed',
          finishedAt: new Date().toISOString(),
          agent: 'native',
          model: options.loopModelOverride?.name ?? options.resolvedModel ?? '',
          intendedModel: options.resolvedModel ?? options.loopModelOverride?.name ?? null,
          executedModel: err.reportedModel,
          // allow-executed-model-resolver: HOK-3498 reserves contradicted + provider_substitution for a provider-identity mismatch; the live error is the authoritative evidence.
          executionEvidence: {
            status: 'contradicted',
            source: 'provider-response',
            ...piRuntimeVersionsField(),
            detail: `${err.reason}: expected=${err.expectedModel} reported=${err.reportedModel ?? '(none)'} turn=${err.turnIndex}`,
            recordedAt: new Date().toISOString(),
            ...(err.reportedModel ? { providerReportedModel: err.reportedModel } : {}),
            requestedWireId: err.requestedWireId,
            certifiedTarget: err.expectedModel,
            identityVerdict: 'mismatch',
            transportProvider: 'openrouter',
            ...(err.responseId ? { responseId: err.responseId } : {}),
          },
          modelAttributionEligible: false,
          modelAttributionIneligibleReason: 'provider_substitution',
          notes: `Native planning failed: ${err.message}`,
          failureReason: err.reason,
        });
      } catch (updateError) {
        console.warn(`Failed to update planning stage result on identity mismatch: ${(updateError as Error).message}`);
      }
      writeHookStatus(hookPath, 'error', 'process_exit', err.message, 'native');
      writeTextStatus(options.session, options.issue, 'native planning identity_mismatch');
      throw err;
    }
    writeHookStatus(hookPath, 'error', 'process_exit', (err as Error).message, 'native');
    writeTextStatus(options.session, options.issue, 'planning error');
    throw err;
  }
}
