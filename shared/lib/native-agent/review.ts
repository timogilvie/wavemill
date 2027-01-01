import { bindStageAttempt } from '../stage-result.ts';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AgentMessage, Message } from './messages.ts';
import type { AgentContext, LoopBudget, LoopStopReason, WavemillLoopConfig } from './loop.ts';
import {
  budgetExhaustionFromLoop,
  budgetKindForStopReason,
  describeBudgetExhaustion,
  finalProviderErrorMessage,
  type BudgetExhaustedFact,
} from './budget-exhaustion.ts';
import { resolveNativeStageTimeSplit, type NativeStageTimeSplit } from './stage-time-split.ts';
import { runWavemillLoop } from './loop.ts';
import { snapshotPayloadsForFailure } from './payload-capture.ts';
import { buildStageExecutionUsage } from './prompt-cache.ts';
import { reportPromptCacheHitRate } from './prompt-cache-detector.ts';
import { createNativeModelsCollection } from './models.ts';
import {
  ProviderIdentityMismatchError,
  ProviderIdentityTracker,
  type ProviderIdentitySummary,
} from './provider-identity.ts';
import { invalidateCertificationIdentity } from './certification/identity-invalidation.ts';
import {
  ContextExhaustedError,
  ContextWindowExceededError,
  ContextWindowUnverifiableError,
} from './context-window-guard.ts';
import { REVIEW_MAX_OUTPUT_TOKENS } from './output-limits.ts';
import { isDisabledModel } from '../disabled-models.ts';
import { classifyProviderError, type ProviderErrorKind } from './provider-error-classifier.ts';
import {
  assertOpenRouterBalanceSufficient,
  capOpenRouterMaxTokensForBalance,
} from './openrouter-credits-guard.ts';
import { TranscriptWriter, type TranscriptEvent, type TranscriptToolResult } from './transcript.ts';
import { SessionStreamWriter, resolveSessionEventStreamPath } from './session-stream.ts';
import { piRuntimeVersionsField, resolvePiRuntimeVersions } from './pi-runtime-version.ts';
import { captureToolDecisionsFromStream } from './tool-decision-capture.ts';
import {
  buildNativeProviderResolutionFailureMessage,
  getNativeProviderApiKey,
  resolveNativeAgentProviders,
  type ReadyNativeProviderEntry,
} from './providers.ts';
import { createReadOnlyTools, READ_ONLY_PATH_FIELDS } from './tools/read-only.ts';
import { createGitTools, gitAfterToolCall, gitToolPolicyConfig } from './tools/git.ts';
import {
  createBrowserTools,
  BROWSER_PATH_FIELDS,
  type BrowserToolsCleanupHandle,
} from './tools/browser.ts';
import { createReviewScoringTools } from './tools/review-scoring.ts';
import { CODE_SEARCH_PATH_FIELDS, createCodeSearchTools } from './tools/code-search.ts';
import { createScreenshotTools } from './tools/screenshot.ts';
import { createToolRegistry } from './tools/registry.ts';
import type { ToolDescriptor } from './tools/types.ts';
import {
  createLaunchMenuProvider,
  formatMenuDenials,
} from './tools/menu-resolver.ts';
import { inferCertificationSnapshotForPhase } from './tools/certification-snapshot.ts';
import {
  getNativeBrowserConfig,
  getNativeCodeSearchConfig,
  loadWavemillConfig,
  type WavemillConfig,
} from '../config.ts';
import { renderNativePhasePrompt, type NativePhasePromptOptions } from './prompts.ts';
import type { ReviewContext } from '../review-context-gatherer.ts';
import { logPromptUsage } from '../prompt-registry.ts';
import { recordUse } from '../resource-manifest.ts';
import { registerNativeRuntime } from '../resource-adapters/native-runtime-adapter.ts';
import type { ReviewEngineOptions, ReviewFinding, ReviewResult } from '../review-engine.ts';
import {
  buildBudgetedReviewPrompt,
  parseNativeReviewResponse,
} from '../review-engine.ts';
import { resolveModelAdapter } from '../model-adapters/resolve-adapter.ts';
import type { TransportAdapter } from '../model-adapters/transport-adapter.ts';
import { loadPromptResourceSync } from '../resource-retrieval.ts';
import { createCleanupTracker, runCleanup, type CleanupReason } from './cleanup.ts';
import {
  STAGE_FAILURE_ENVELOPE_SCHEMA_VERSION,
  buildBudgetExhaustionEnvelope,
  deleteStageFailureEnvelope,
  writeStageFailureEnvelope,
  type StageFailureCause,
  type StageFailureEnvelope,
} from './stage-failure-envelope.ts';
import {
  NATIVE_CONTEXT_WINDOW_EXCEEDED_CATEGORY,
  NATIVE_REVIEW_TIMEOUT_CATEGORY,
  PROVIDER_CREDIT_EXHAUSTED_CATEGORY,
  REVIEW_MODEL_UNLAUNCHABLE_FAILURE_CATEGORY,
  readStageResult,
  updateStageResult,
} from '../stage-result.ts';
import { resolveStageExecutionTruth } from '../executed-model-resolver.ts';
import { equivalentOpenRouterModelIds } from '../openrouter-catalog.ts';
import { getNativeContextManagementConfig, getNativePayloadCaptureConfig, getNativeReviewTimeoutConfig } from '../config.ts';
import type { NormalizedPricing } from '../openrouter-catalog.ts';
import { launchTaskIdentity, buildAttemptId, nativeLaunchKind, newSessionRef, recordLaunch } from '../session-ownership.ts';
import { loopCostLimitUsd, resolveTaskSpendRemainder } from '../task-spend.ts';
import {
  buildExecutedIdentity,
  type ExecutedIdentity,
} from '../challenge-execution-contract.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const NATIVE_REVIEW_PHASE_PROMPT_PATH = resolve(
  __dirname,
  '../../../tools/prompts/native-read-only-phase.md',
);
const REVIEW_ANALYSIS_TURN_LIMIT = 10;
const REVIEW_TOOL_CALL_LIMIT = 30;
const REVIEW_FINAL_SYNTHESIS_PROMPT = [
  'Stop investigating. This is your reserved terminal synthesis turn.',
  'Using only the evidence already gathered, return the required review JSON now.',
  'Do not call tools, narrate your process, or wrap the JSON in Markdown.',
].join(' ');

export interface DeniedToolRecord {
  tool: string;
  reason: string;
  message: string;
}

interface SelectedProviderSuccess {
  ok: true;
  entry: ReadyNativeProviderEntry;
  /** Populated only when a specific analysis model was requested (routed or challenge-pinned). */
  requestedModel?: string;
  /**
   * Legacy: set when the requested model could not be selected and a fallback
   * ran instead. `selectReviewProvider` no longer falls back (HOK-3247); kept
   * so stubbed selections in tests and older callers still type-check.
   */
  fallbackReason?: string;
}

interface SelectedProviderFailure {
  ok: false;
  message: string;
  /**
   * Set when a specific model was requested and no ready provider serves it
   * (HOK-3247): a refusal, not a pool outage.
   */
  requestedModel?: string;
}

type SelectedProvider = SelectedProviderSuccess | SelectedProviderFailure;

/** Type guard usable without strictNullChecks (the static tsconfig is non-strict). */
function isSelectedProviderFailure(provider: SelectedProvider): provider is SelectedProviderFailure {
  return provider.ok === false;
}

/**
 * Normalize a requested model selector down to the bare model id and an
 * optional provider hint, tolerating the `provider/model`,
 * `native-provider/model`, and bare `model` forms observed across challenge
 * routing and agent-identifier strings.
 */
function parseRequestedNativeModel(requested: string): { providerName?: string; modelId: string } {
  const trimmed = requested.trim();
  const separatorIndex = trimmed.indexOf('/');
  if (separatorIndex <= 0) {
    return { modelId: trimmed };
  }
  const rawProvider = trimmed.slice(0, separatorIndex);
  const modelId = trimmed.slice(separatorIndex + 1);
  const providerName = rawProvider.startsWith('native-') ? rawProvider.slice('native-'.length) : rawProvider;
  return { providerName: providerName || undefined, modelId };
}

/**
 * Same model, not "a ready model": the requested id must name this entry's
 * model. OpenRouter ids compare through `equivalentOpenRouterModelIds` — the
 * same alias canonicalization the native launch probe
 * (`tools/check-native-agent-launch.ts`) uses — so the Wavemill alias the
 * router emits ("qwen-3-coder") matches the configured slug
 * ("qwen/qwen3-coder"). Different models never match.
 */
function matchesRequestedModel(
  entry: ReadyNativeProviderEntry,
  requested: { providerName?: string; modelId: string },
): boolean {
  if (requested.providerName && requested.providerName !== entry.providerName) return false;
  if (entry.modelId === requested.modelId) return true;
  if (entry.providerName !== 'openrouter') return false;
  const requestedIds = new Set(equivalentOpenRouterModelIds(requested.modelId));
  return equivalentOpenRouterModelIds(entry.modelId).some((id) => requestedIds.has(id));
}

function nativeReviewFailure(
  context: ReviewContext,
  category: string,
  description: string,
  deniedTools: DeniedToolRecord[] = [],
  substantiveAnalysisIdentity?: ExecutedIdentity,
): ReviewResult {
  const blocker: ReviewFinding = {
    severity: 'blocker',
    location: 'native-runtime',
    category,
    description,
  };

  return {
    verdict: 'not_ready',
    codeReviewFindings: [blocker],
    failureCategory: category,
    reviewToolError: description,
    ...(substantiveAnalysisIdentity ? { substantiveAnalysisIdentity } : {}),
    metadata: {
      branch: context.metadata.branch,
      files: context.metadata.files,
      hasUiChanges: context.metadata.hasUiChanges,
      designContextAvailable: context.designContext !== null,
      uiVerificationRun: false,
      deniedTools,
    },
  };
}

function nativeReviewNoEvidenceFailure(
  context: ReviewContext,
  category: string,
  description: string,
  deniedTools: DeniedToolRecord[] = [],
  substantiveAnalysisIdentity?: ExecutedIdentity,
  metadata: Partial<NonNullable<ReviewResult['metadata']>> = {},
): ReviewResult {
  return {
    verdict: 'error',
    codeReviewFindings: [],
    failureCategory: category,
    reviewToolError: description,
    ...(substantiveAnalysisIdentity ? { substantiveAnalysisIdentity } : {}),
    metadata: {
      branch: context.metadata.branch,
      files: context.metadata.files,
      hasUiChanges: context.metadata.hasUiChanges,
      designContextAvailable: context.designContext !== null,
      uiVerificationRun: false,
      deniedTools,
      ...metadata,
    },
  };
}

function buildReviewToolRegistry(
  worktreePath: string,
  config?: WavemillConfig,
  options: {
    browserConfig?: ReturnType<typeof getNativeBrowserConfig> | null;
    browserAdapterFactory?: Parameters<typeof createBrowserTools>[0]['adapterFactory'];
    repoDir?: string;
  } = {},
) {
  const browserBundle = createBrowserTools({
    config: options.browserConfig ?? null,
    adapterFactory:
      options.browserAdapterFactory ??
      (() => {
        throw new Error(
          'browser_adapter_missing: no browser adapter factory was supplied to the review runtime',
        );
      }),
  });
  const readOnlyDescriptors = createReadOnlyTools(worktreePath);
  const searchTextDescriptor = readOnlyDescriptors.find(
    (d) => d.metadata.name === 'search_text',
  );
  const codeSearchConfig = getNativeCodeSearchConfig(options.repoDir);
  const codeSearchDescriptors = codeSearchConfig.enabled
    ? createCodeSearchTools({
        config: codeSearchConfig,
        worktreePath,
        ...(searchTextDescriptor
          ? { searchTextExecutor: searchTextDescriptor.execute as Parameters<typeof createCodeSearchTools>[0]['searchTextExecutor'] }
          : {}),
      })
    : [];
  const descriptors: ToolDescriptor[] = [
    ...readOnlyDescriptors,
    ...createGitTools(worktreePath),
    ...browserBundle.descriptors,
    ...codeSearchDescriptors,
    ...createScreenshotTools(browserBundle.getSession, worktreePath).descriptors,
  ];
  // Conditional advanced-family inclusion (HOK-3061 trap #2): only advertise
  // the eval-scoring descriptors in the prompt catalog when the operator has
  // opted in via `nativeAgent.advanced.eval.enabled`. `computeEligibility`
  // remains the authoritative second gate.
  if (config?.nativeAgent?.advanced?.eval?.enabled === true) {
    descriptors.push(...createReviewScoringTools(worktreePath));
  }
  const registry = createToolRegistry(descriptors);
  const phase = 'review' as const;
  const phaseTools = registry.getTools({ phase });
  return {
    registry,
    descriptors,
    phaseTools,
    phaseMetadata: registry.list({ phase }),
    browserCleanup: browserBundle.cleanup as BrowserToolsCleanupHandle,
  };
}

function loadNativeReviewPrompt(
  repoDir: string,
  options: NativePhasePromptOptions = {},
): { content: string; promptRef: ReturnType<typeof logPromptUsage> } {
  const template = readFileSync(NATIVE_REVIEW_PHASE_PROMPT_PATH, 'utf-8');
  // Log the unrendered template so the prompt hash tracks the template version
  // rather than the per-phase tool list rendered into it.
  const promptRef = logPromptUsage(NATIVE_REVIEW_PHASE_PROMPT_PATH, template, { repoDir });
  return { content: renderNativePhasePrompt(template, options), promptRef };
}

function makeTranscriptPath(repoDir: string, sessionId: string): string {
  const runId = process.env.WAVEMILL_SESSION || 'manual-review';
  const baseDir = process.env.WAVEMILL_RUN_DIR
    ? join(process.env.WAVEMILL_RUN_DIR, 'native-sessions')
    : join(repoDir, '.wavemill', 'runs', runId, 'native-sessions');
  mkdirSync(baseDir, { recursive: true });
  return join(baseDir, `${sessionId}.jsonl`);
}

function makeSessionId(branch: string, launchToken: string): string {
  const session = process.env.WAVEMILL_SESSION || 'manual-review';
  const safeBranch = branch.replace(/[^A-Za-z0-9._-]+/g, '-');
  // HOK-3447: per-launch token — two review launches on one branch are two
  // attempts, never one collapsed sessionRef. Placed before the phase so
  // `parseDecisionSessionId` still reads `…-review-<branch>`.
  return `${session}-${launchToken}-review-${safeBranch}`;
}

function registerNativeReviewRuntime(input: {
  repoDir: string;
  provider: ReadyNativeProviderEntry;
  tools: readonly { name: string; class: string }[];
  promptRef: ReturnType<typeof logPromptUsage>;
}): void {
  const refs = registerNativeRuntime({
    phase: 'review',
    provider: input.provider.providerName,
    model: input.provider.modelId,
    api: String(input.provider.model.api),
    tools: input.tools,
    promptRef: input.promptRef ?? undefined,
    repoDir: input.repoDir,
  });

  const sessionId = process.env.WAVEMILL_SESSION;
  if (!sessionId) {
    return;
  }

  if (input.promptRef) {
    recordUse(sessionId, 'review', input.promptRef, input.repoDir);
  }
  if (refs.runtime) {
    recordUse(sessionId, 'review', refs.runtime, input.repoDir);
  }
  if (refs.toolSet) {
    recordUse(sessionId, 'review', refs.toolSet, input.repoDir);
  }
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

/**
 * Ready review providers, minus any model held by the `DISABLED_MODEL_IDS`
 * kill-switch. Coding and challenge launches already honour that list; review
 * did not, so a disabled model that sorts first (gemini-3.1-pro-preview, held
 * for HOK-3158) kept reviewing every PR and returned verdict-less JSON, which
 * exhausted review-infra recovery on each retry (HOK-3177 / #1603).
 */
export function readyReviewEntries(
  providers: ReturnType<typeof resolveNativeAgentProviders>,
): ReadyNativeProviderEntry[] {
  return providers.filter(
    (entry): entry is ReadyNativeProviderEntry =>
      entry.status === 'ready' && !isDisabledModel(entry.modelId),
  );
}

/**
 * Select the native provider entry that performs substantive review
 * analysis.
 *
 * When `requestedModel` is given (the routed reviewer, or a reviewer-stage
 * challenge pin), only the ready entry serving exactly that model is
 * selected. If none is ready the selection is refused (HOK-3247) — it never
 * falls back to another ready entry, because a review analysed by a different
 * model is attributed to the wrong reviewer (the HOK-2969 fallback let a
 * gpt-5.6 vs claude-opus challenge run both analyses on gemini-2.5-flash).
 *
 * With no requested model (manual `wavemill review`, harness replay) the
 * first ready entry is used, as before.
 */
export function selectReviewProviderFromEntries(
  readyEntries: ReadyNativeProviderEntry[],
  requestedModel?: string,
): SelectedProviderSuccess | { ok: false; requestedModel?: string } {
  if (requestedModel) {
    const parsed = parseRequestedNativeModel(requestedModel);
    const exactMatch = readyEntries.find((entry) => matchesRequestedModel(entry, parsed));
    return exactMatch
      ? { ok: true, entry: exactMatch, requestedModel }
      : { ok: false, requestedModel };
  }
  const readyEntry = readyEntries[0];
  return readyEntry ? { ok: true, entry: readyEntry } : { ok: false };
}

function selectReviewProvider(
  repoDir: string,
  env: NodeJS.ProcessEnv = process.env,
  requestedModel?: string,
): SelectedProvider {
  const providers = resolveNativeAgentProviders(repoDir, { env, phase: 'review' });
  const selection = selectReviewProviderFromEntries(readyReviewEntries(providers), requestedModel);
  if (selection.ok) {
    return selection;
  }
  if (selection.requestedModel) {
    const ready = readyReviewEntries(providers).map((entry) => `${entry.providerName}/${entry.modelId}`);
    return {
      ok: false,
      requestedModel: selection.requestedModel,
      message:
        `review-model-unlaunchable: model=${selection.requestedModel} agent=native ` +
        `reason=no-ready-native-provider detail="no ready native review provider serves exactly this model` +
        ` (ready: ${ready.length > 0 ? ready.join(', ') : 'none'}); refusing to analyse with a different model"`,
    };
  }
  return {
    ok: false,
    message: buildNativeProviderResolutionFailureMessage('review', providers),
  };
}

function extractFinalAssistantText(messages: AgentMessage[]): string {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.role !== 'assistant' || !Array.isArray(message.content)) {
      continue;
    }
    return message.content
      .filter((block): block is Extract<typeof message.content[number], { type: 'text'; text: string }> => (
        typeof block === 'object' && block !== null && block.type === 'text' && typeof block.text === 'string'
      ))
      .map((block) => block.text)
      .join('\n');
  }
  return '';
}

function extractDeniedTools(events: TranscriptEvent[]): DeniedToolRecord[] {
  return events
    .filter((event): event is TranscriptToolResult => event.type === 'tool_result')
    .filter((event) => event.isError && typeof event.content === 'string')
    .map((event) => {
      if (event.content.startsWith('phase_denied:')) {
        return {
          tool: event.toolName,
          reason: 'phase_denied',
          message: event.content,
        };
      }
      if (event.content.startsWith('path_denied:')) {
        return {
          tool: event.toolName,
          reason: 'path_denied',
          message: event.content,
        };
      }
      return null;
    })
    .filter((entry): entry is DeniedToolRecord => entry !== null);
}

/** Description of a non-budget terminal stop; budget stops use `describeBudgetExhaustion` (HOK-3362). */
function stopReasonDescription(stopReason: LoopStopReason): string {
  switch (stopReason) {
    case 'aborted':
      return 'Native review was aborted before producing a final JSON result.';
    case 'error':
      return 'Native review failed before producing a final JSON result.';
    default:
      return `Native review stopped with "${stopReason}" before producing a final JSON result.`;
  }
}

/**
 * Map a classified provider error to the canonical review failure taxonomy
 * (HOK-2964). Only typed context-window and billing/credit conditions get a
 * dedicated infrastructure category; every other provider error kind keeps
 * the generic `native-review-failed` category so it is not mistaken for a
 * bounded-recoverable condition.
 */
function reviewFailureCategoryForProviderErrorKind(kind: ProviderErrorKind | undefined): string {
  switch (kind) {
    case 'context-window-exceeded':
      return NATIVE_CONTEXT_WINDOW_EXCEEDED_CATEGORY;
    case 'provider-credit-exhausted':
      return PROVIDER_CREDIT_EXHAUSTED_CATEGORY;
    default:
      return 'native-review-failed';
  }
}

/**
 * Map a non-budget terminal loop stop (plus any classified provider error kind)
 * to the typed native stage-failure cause (HOK-3064). Budget stops never reach
 * this: they record the one budget fact (`buildBudgetExhaustionEnvelope`,
 * HOK-3362). An explicit abort is `cancelled`; a provider error carries its
 * classified sub-kind. An `error` stop with no classifiable provider kind stays
 * `unknown` so it is excluded from quality signals while remaining visible via
 * bounded evidence.
 */
function stageFailureCauseForStopReason(
  stopReason: LoopStopReason,
  providerErrorKind: ProviderErrorKind | undefined,
): StageFailureCause {
  if (stopReason === 'aborted') {
    return 'cancelled';
  }
  switch (providerErrorKind) {
    case 'provider-transient-error':
      return 'provider-outage';
    case 'provider-credit-exhausted':
      return 'provider-credit-exhausted';
    case 'provider-config-error':
      return 'provider-config-error';
    case 'context-window-exceeded':
      return 'context-window-exceeded';
    default:
      return 'unknown';
  }
}

function cleanupReasonForStopReason(stopReason: LoopStopReason): CleanupReason | null {
  if (stopReason === 'aborted') {
    return 'aborted';
  }
  if (budgetKindForStopReason(stopReason) === 'model_time') {
    return 'timeout';
  }
  return null;
}

function readRecoveryTimeout(featureDir?: string): { attempt?: number; timeoutMs?: number } {
  if (!featureDir) return {};
  try {
    const parsed = JSON.parse(readFileSync(join(featureDir, '.review-infra-recovery.json'), 'utf-8')) as {
      nativeTimeoutAttempt?: unknown;
      attempt?: unknown;
      effectiveNativeTimeoutMs?: unknown;
      timeoutMs?: unknown;
    };
    const raw = parsed.nativeTimeoutAttempt ?? parsed.attempt;
    const timeout = parsed.effectiveNativeTimeoutMs ?? parsed.timeoutMs;
    return {
      ...(Number.isInteger(raw) && (raw as number) >= 0 ? { attempt: raw as number } : {}),
      ...(Number.isInteger(timeout) && (timeout as number) > 0 ? { timeoutMs: timeout as number } : {}),
    };
  } catch {
    return {};
  }
}

function reviewInputMetadata(context: ReviewContext): Pick<NonNullable<ReviewResult['metadata']>,
  'reviewInputDiffBytes' | 'reviewInputTaskPacketBytes' | 'reviewInputFileCount'
> {
  return {
    reviewInputDiffBytes: Buffer.byteLength(context.diff ?? '', 'utf8'),
    reviewInputTaskPacketBytes: Buffer.byteLength(context.taskPacket ?? '', 'utf8'),
    reviewInputFileCount: context.metadata.files.length,
  };
}

/**
 * Share of the reviewer's context window kept free of review input for the
 * native loop's own tool calls and results (HOK-3249).
 */
const NATIVE_REVIEW_TOOL_TURN_SHARE = 0.25;

/** The review-phase adapter for a native model; null when the resolver cannot place it. */
function resolveNativeReviewAdapter(model: string, repoDir: string): TransportAdapter | null {
  return resolveModelAdapter({ model, phase: 'review', repoDir, reservedOutputTokens: REVIEW_MAX_OUTPUT_TOKENS }).adapter;
}

const nativeReviewDeps: {
  extractDeniedTools: typeof extractDeniedTools;
  extractFinalAssistantText: typeof extractFinalAssistantText;
  getNativeProviderApiKey: typeof getNativeProviderApiKey;
  loadNativeReviewPrompt: typeof loadNativeReviewPrompt;
  registerNativeReviewRuntime: typeof registerNativeReviewRuntime;
  resolveNativeReviewAdapter: typeof resolveNativeReviewAdapter;
  runWavemillLoop: typeof runWavemillLoop;
  selectReviewProvider: typeof selectReviewProvider;
  browserAdapterFactory: Parameters<typeof createBrowserTools>[0]['adapterFactory'];
} = {
  extractDeniedTools,
  extractFinalAssistantText,
  getNativeProviderApiKey,
  loadNativeReviewPrompt,
  registerNativeReviewRuntime,
  resolveNativeReviewAdapter,
  runWavemillLoop,
  selectReviewProvider,
  browserAdapterFactory: () => {
    throw new Error(
      'browser_adapter_missing: no browser adapter factory was supplied to the review runtime',
    );
  },
};

export async function runNativeReview(
  context: ReviewContext,
  repoDir: string,
  options: ReviewEngineOptions = {},
): Promise<ReviewResult> {
  const requestedAnalysisModel = options.model?.trim() || undefined;
  const selected = nativeReviewDeps.selectReviewProvider(repoDir, process.env, requestedAnalysisModel);
  if (isSelectedProviderFailure(selected)) {
    const provider = selected;
    if (provider.requestedModel) {
      // The requested reviewer has no ready provider: refuse rather than
      // analyse with another model (HOK-3247).
      return nativeReviewNoEvidenceFailure(
        context,
        REVIEW_MODEL_UNLAUNCHABLE_FAILURE_CATEGORY,
        provider.message,
        [],
        buildExecutedIdentity({
          role: 'substantive_analysis',
          requestedModel: provider.requestedModel,
          resolvedModel: 'unresolved',
          agent: 'native',
          source: 'derived',
          fallbackReason: 'review_model_unlaunchable',
        }),
      );
    }
    // Provider resolution failed before any analysis ran (HOK-3106): route
    // through the no-evidence result shape so this infra condition never
    // masquerades as a substantive `not_ready` review verdict that would
    // otherwise feed the ready gate and burn its retry budget.
    return nativeReviewNoEvidenceFailure(context, 'native-runtime-unavailable', provider.message);
  }
  const provider = selected as SelectedProviderSuccess;

  // `resolvedModel` must stay in the same bare-model-id namespace as
  // `requestedModel` (challenge routing emits bare ids like "glm-5.3", never
  // the "provider/model" canonical form) — comparing against the canonical
  // form would report a mismatch on every exact match (HOK-2969).
  const resolvedModelId = provider.entry.modelId;
  const recoveryTimeout = readRecoveryTimeout(options.featureDir);
  const timeoutAttempt = options.nativeTimeoutAttempt ?? recoveryTimeout.attempt;
  const timeoutConfig = getNativeReviewTimeoutConfig(
    repoDir,
    requestedAnalysisModel ?? resolvedModelId,
    timeoutAttempt ?? 0,
  );
  const effectiveNativeTimeoutMs = options.timeout ?? recoveryTimeout.timeoutMs ?? timeoutConfig.timeoutMs;
  // Canonical execution identity (HOK-3064): one OpenRouter review must not
  // split between `native` and `native-openrouter` across intent, stage result,
  // eval, abort marker, and health state. The stage result's top-level `agent`
  // stays `native` for backward compatibility with recovery readers; the
  // canonical identity travels on the artifacts + the failure envelope, which
  // is what challenge selection-health consumes.
  const canonicalProvider = provider.entry.providerName;
  const canonicalModel = provider.entry.modelId;
  const canonicalAgent = `native-${provider.entry.providerName}`;
  const nativeReviewMetadata = {
    effectiveNativeTimeoutMs,
    nativeTimeoutAttempt: timeoutConfig.attempt,
    nativeTimeoutBaseMs: timeoutConfig.baseTimeoutMs,
    nativeTimeoutMaxMs: timeoutConfig.maxMs,
    nativeTimeoutMultiplier: timeoutConfig.multiplier,
    reviewProvider: canonicalProvider,
    reviewAgent: canonicalAgent,
    ...reviewInputMetadata(context),
  };
  const substantiveAnalysisIdentity = buildExecutedIdentity({
    role: 'substantive_analysis',
    requestedModel: provider.requestedModel,
    resolvedModel: resolvedModelId,
    agent: `native-${provider.entry.providerName}`,
    source: provider.requestedModel ? 'route' : 'derived',
    fallbackReason: provider.fallbackReason,
  });

  // HOK-3169: short-circuit an empty review diff before invoking the model.
  // Running the reviewer on a zero-byte diff invites it to improvise a
  // non-verdict (which later surfaces as `native-review-malformed-response`
  // and parks the task). Checking the raw byte count — not a trimmed string
  // — keeps diffs that only contain whitespace-looking content (e.g. file
  // renames) going to the model.
  if (Buffer.byteLength(context.diff ?? '', 'utf8') === 0) {
    return nativeReviewNoEvidenceFailure(
      context,
      'review-scope-empty',
      'Native review input diff is empty; refusing to invoke the model.',
      [],
      substantiveAnalysisIdentity,
      nativeReviewMetadata,
    );
  }

  const template = loadPromptResourceSync({
    kind: 'prompt',
    role: 'reviewer',
    persona: 'general',
    operatingMode: options.operatingMode ?? 'normal',
  }).content;
  if (!template) {
    return nativeReviewFailure(
      context,
      'native-review-prompt-missing',
      'Native review could not load the general review prompt template.',
      [],
      substantiveAnalysisIdentity,
    );
  }

  const wavemillConfig = loadWavemillConfig(repoDir);
  const browserConfig = getNativeBrowserConfig(repoDir);
  const {
    phaseMetadata,
    registry,
    descriptors: reviewDescriptors,
    browserCleanup,
  } = buildReviewToolRegistry(repoDir, wavemillConfig, {
    browserConfig,
    // The real browser driver is supplied by the review runtime host. When no
    // driver is available, the descriptor factory returns an empty list, so
    // the factory here is only invoked when browser tools were built.
    browserAdapterFactory: nativeReviewDeps.browserAdapterFactory,
    repoDir,
  });
  const menuLaunchProvider = createLaunchMenuProvider({
    phase: 'review',
    config: wavemillConfig,
    certification: inferCertificationSnapshotForPhase({
      phase: 'review',
      readyProviderPresent: true,
      loopModelOverridePresent: false,
    }),
    descriptors: reviewDescriptors,
  });
  if (menuLaunchProvider.initialMenu.denials.length > 0) {
    const formatted = formatMenuDenials(menuLaunchProvider.initialMenu.denials);
    if (formatted) {
      console.warn(`[native-review] menu denials:\n${formatted}`);
    }
  }
  const { content: systemPrompt, promptRef } = nativeReviewDeps.loadNativeReviewPrompt(repoDir, {
    tools: phaseMetadata,
    phase: 'review',
  });
  nativeReviewDeps.registerNativeReviewRuntime({
    repoDir,
    provider: provider.entry,
    tools: phaseMetadata,
    promptRef,
  });

  // Budget the diff to the reviewer (HOK-3249), leaving room for the system
  // prompt and the loop's tool turns. A diff whose code alone cannot fit is
  // refused by the loop's own context-window preflight below.
  const reviewAdapter = nativeReviewDeps.resolveNativeReviewAdapter(resolvedModelId, repoDir);
  const { prompt: userPrompt, reviewInput } = buildBudgetedReviewPrompt({
    template,
    context,
    skipDesignContext: true,
    adapter: reviewAdapter,
    repoDir,
    reservedTokens: reviewAdapter
      ? reviewAdapter.countTokens(systemPrompt)
        + Math.floor((reviewAdapter.limits.contextWindowTokens ?? 0) * NATIVE_REVIEW_TOOL_TURN_SHARE)
      : 0,
  });
  nativeReviewMetadata.reviewInputDiffBytes = Buffer.byteLength(reviewInput.text, 'utf8');

  const apiKey = nativeReviewDeps.getNativeProviderApiKey(provider.entry);
  if (!apiKey) {
    // Absent-credential preflight failure (HOK-3106): same infra shape as the
    // provider-resolution branch above — no analysis ran, so this must not
    // ship as a `not_ready` verdict with a synthetic blocker.
    return nativeReviewNoEvidenceFailure(
      context,
      'native-runtime-unavailable',
      `${provider.entry.apiKeyEnv} resolved to an empty value for native review.`,
      [],
      substantiveAnalysisIdentity,
    );
  }

  // HOK-3447: every review launch is its own attempt (distinct runtime ref,
  // distinct attempt identity) so a re-review is never collapsed into the
  // launch it replaced.
  const launchToken = newSessionRef();
  const sessionId = makeSessionId(context.metadata.branch, launchToken);
  const launchedAt = new Date();
  const launchKind = nativeLaunchKind();
  // HOK-3328: own the transcript's session before the loop starts.
  const ownership = recordLaunch(options.featureDir, {
    ...(options.issue ? { taskIdentity: launchTaskIdentity(repoDir, options.issue) } : {}),
    sessionRef: sessionId,
    harness: 'native',
    kind: launchKind,
    stage: 'review',
    model: resolvedModelId,
    launchedAt,
    attemptId: buildAttemptId(launchKind, null, launchedAt, launchToken),
  });
  if (options.featureDir && ownership?.attemptRef) await bindStageAttempt(options.featureDir, 'review', ownership.attemptRef);
  const transcriptPath = makeTranscriptPath(repoDir, sessionId);
  const transcriptWriter = new TranscriptWriter({
    sessionId,
    model: provider.entry.modelId,
    api: String(provider.entry.model.api),
    provider: provider.entry.providerName,
    worktreePath: repoDir,
    gitBranch: context.metadata.branch,
    path: transcriptPath,
  });
  const transcriptEvents: TranscriptEvent[] = [];

  // Native review canonical session-event stream (HOK-2076). One JSONL per
  // review session; feeds the tool-decision corpus after the loop finishes.
  // Best-effort: any writer failure warns but never blocks review.
  const reviewEventStreamPath = resolveSessionEventStreamPath(sessionId, repoDir);
  let reviewSessionStreamWriter: SessionStreamWriter | undefined;
  try {
    reviewSessionStreamWriter = new SessionStreamWriter({
      sessionId,
      traceId: process.env.WAVEMILL_SESSION || sessionId,
      phase: 'review',
      path: reviewEventStreamPath,
    }, repoDir);
    reviewSessionStreamWriter.writeSessionStarted({
      initialConfigDigest: `model:${provider.entry.providerName}:${provider.entry.modelId}`,
      piRuntimeVersions: resolvePiRuntimeVersions(),
    });
  } catch (error) {
    console.warn(`Failed to init review session stream: ${(error as Error).message}`);
    reviewSessionStreamWriter = undefined;
  }
  const reviewSessionStreamConfig = reviewSessionStreamWriter
    ? {
        sessionId,
        traceId: process.env.WAVEMILL_SESSION || sessionId,
        phase: 'review' as const,
        eventStreamPath: reviewEventStreamPath,
        repoDir,
        initialConfigDigest: `model:${provider.entry.providerName}:${provider.entry.modelId}`,
        writerInstance: reviewSessionStreamWriter,
      }
    : undefined;

  // Record the typed native stage-failure envelope for a terminal review
  // attempt (HOK-3064) as soon as the cause is known and BEFORE cleanup can
  // erase process/session context. Gated on `featureDir` (same gate as
  // `updateStageResult`); best-effort so envelope recording never masks the
  // underlying review failure. Identity comes from the already-selected
  // provider entry so the failed model/provider is not left immediately
  // reselectable under a split/unknown health key.
  const recordReviewFailureEnvelope = (
    cause: StageFailureCause,
    detail: string,
    extra: { stopReason?: string; providerErrorKind?: string } = {},
  ): void => {
    if (!options.featureDir) {
      return;
    }
    // HOK-3261: keep the last request bodies beside the session transcript,
    // outside the feature dir, so they survive reaping.
    const payloadCaptureDir = snapshotPayloadsForFailure(
      options.featureDir,
      'review',
      transcriptPath.replace(/\.jsonl$/, '.native-payloads'),
    );
    const envelope: StageFailureEnvelope = {
      schemaVersion: STAGE_FAILURE_ENVELOPE_SCHEMA_VERSION,
      stage: 'review',
      cause,
      ...(extra.stopReason ? { stopReason: extra.stopReason } : {}),
      ...(extra.providerErrorKind ? { providerErrorKind: extra.providerErrorKind } : {}),
      ...(Number.isInteger(timeoutConfig.attempt) ? { retryAttempt: timeoutConfig.attempt } : {}),
      ...(Number.isInteger(effectiveNativeTimeoutMs) ? { configuredTimeoutMs: effectiveNativeTimeoutMs } : {}),
      provider: canonicalProvider,
      model: canonicalModel,
      ...(provider.requestedModel ? { requestedModel: provider.requestedModel } : {}),
      agent: canonicalAgent,
      evidence: {
        source: 'native-runtime',
        detail,
        transcriptPath,
        ...(payloadCaptureDir ? { payloadCaptureDir } : {}),
      },
      createdAt: new Date().toISOString(),
    };
    try {
      writeStageFailureEnvelope(options.featureDir, envelope);
    } catch {
      // Never let envelope recording fail the review failure it describes.
    }
  };

  /** HOK-3362: the one budget-exhaustion envelope, with review's retry/timeout context. */
  const recordReviewBudgetExhaustion = (fact: BudgetExhaustedFact, timeSplit?: NativeStageTimeSplit | null): void => {
    if (!options.featureDir) {
      return;
    }
    try {
      writeStageFailureEnvelope(options.featureDir, buildBudgetExhaustionEnvelope({
        stage: 'review',
        fact,
        provider: canonicalProvider,
        model: canonicalModel,
        agent: canonicalAgent,
        ...(provider.requestedModel ? { requestedModel: provider.requestedModel } : {}),
        transcriptPath,
        timeSplit,
        payloadCaptureDir: snapshotPayloadsForFailure(
          options.featureDir,
          'review',
          transcriptPath.replace(/\.jsonl$/, '.native-payloads'),
        ),
        retryAttempt: timeoutConfig.attempt,
        configuredTimeoutMs: effectiveNativeTimeoutMs,
      }));
    } catch {
      // Never let envelope recording fail the review failure it describes.
    }
  };

  // HOK-3162: Models owns auth injection; no Authorization: Bearer here.
  const modelConfig: WavemillLoopConfig['model'] = {
    id: provider.entry.model.id,
    name: provider.entry.model.name,
    api: String(provider.entry.model.api),
    provider: String(provider.entry.model.provider),
    baseUrl: provider.entry.model.baseUrl,
    headers: { ...(provider.entry.model.headers ?? {}) },
    // model.compat is provider-specific opaque config; runtime treats it as unknown.
    compat: provider.entry.model.compat as unknown,
  };
  const nativeModels = createNativeModelsCollection({
    env: {
      [provider.entry.apiKeyEnv]: apiKey,
      OPENAI_API_KEY: provider.entry.providerName === 'openai'
        ? apiKey
        : process.env.OPENAI_API_KEY,
      OPENROUTER_API_KEY: provider.entry.providerName === 'openrouter'
        ? apiKey
        : process.env.OPENROUTER_API_KEY,
    },
    repoDir,
  });

  const loopContext: AgentContext = {
    systemPrompt,
    messages: [{
      role: 'user',
      content: userPrompt,
      timestamp: 0,
    }],
    tools: menuLaunchProvider.providerToolsForContext as unknown as AgentContext['tools'],
  };
  const pricing = normalizedPricingFromModel(modelConfig);
  // HOK-3492: one task spend limit — the recorded budget minus prior owned spend.
  const taskSpend = await resolveTaskSpendRemainder({
    repoDir,
    worktreePath: repoDir,
    featureDir: options.featureDir,
    issueId: options.issue,
    branchName: context.metadata.branch,
    modelId: modelConfig.name ?? modelConfig.id,
    ...(pricing.inputPerMTok !== null && pricing.outputPerMTok !== null
      ? { modelPricing: { inputCostPerMTok: pricing.inputPerMTok, outputCostPerMTok: pricing.outputPerMTok } }
      : {}),
  });
  const taskSpendLimitUsd = loopCostLimitUsd(taskSpend);
  const effectiveMaxTokens = modelConfig.provider === 'openrouter'
    ? capOpenRouterMaxTokensForBalance({
      requestedMaxTokens: REVIEW_MAX_OUTPUT_TOKENS,
      pricing,
      repoDir,
    }) ?? REVIEW_MAX_OUTPUT_TOKENS
    : REVIEW_MAX_OUTPUT_TOKENS;
  if (modelConfig.provider === 'openrouter') {
    assertOpenRouterBalanceSufficient({
      repoDir,
      model: modelConfig.name ?? modelConfig.id,
      pricing,
      reservedOutputTokens: effectiveMaxTokens,
    });
  }

  // Native review needs an evidence-gathering budget independent of transport
  // retry count. Keep larger explicit retry settings backward-compatible while
  // guaranteeing enough analysis turns for repository-scale reviews.
  const analysisTurnLimit = Math.max(REVIEW_ANALYSIS_TURN_LIMIT, (options.maxRetries ?? 1) + 1);
  const cleanupTracker = createCleanupTracker();
  // HOK-3143: provider-identity verification for native review.
  const reviewIdentityTracker = new ProviderIdentityTracker();
  const reviewIdentityExpectation = provider.entry.certifiedIdentity;
  const reviewIdentityConfig = reviewIdentityExpectation
    ? {
      expectation: reviewIdentityExpectation,
      tracker: reviewIdentityTracker,
      onMismatch: async (error: ProviderIdentityMismatchError) => {
        if (!reviewIdentityExpectation.certificationPath) return;
        invalidateCertificationIdentity({
          artifactPath: reviewIdentityExpectation.certificationPath,
          expectedModel: error.expectedModel,
          observedModel: error.reportedModel ?? '(absent)',
          requestedWireId: error.requestedWireId,
          source: 'runtime',
          phase: 'review',
          session: options.session,
          issue: options.issue,
        });
      },
    }
    : undefined;
  const reviewBudget: LoopBudget = {
    // One additional turn is reserved for tool-free terminal synthesis.
    maxTurns: analysisTurnLimit + 1,
    maxToolCalls: REVIEW_TOOL_CALL_LIMIT,
    maxModelTimeMs: effectiveNativeTimeoutMs,
    // HOK-3492: the task's remaining spend bounds the reviewer too.
    ...(taskSpendLimitUsd !== undefined ? { maxCostUsd: taskSpendLimitUsd } : {}),
  };
  let loopResult;
  try {
    loopResult = await nativeReviewDeps.runWavemillLoop({
      model: modelConfig,
      models: nativeModels,
      context: loopContext,
      maxTokens: effectiveMaxTokens,
      contextManagement: getNativeContextManagementConfig(options.repoDir),
      ...(options.featureDir ? { payloadCapture: { featureDir: options.featureDir, stage: 'review', ...getNativePayloadCaptureConfig(options.repoDir) } } : {}),
      promptSizeLog: options.repoDir ? {
        repoDir: options.repoDir,
        stage: 'review',
        session: options.session,
        issue: options.issue,
      } : undefined,
      // AgentMessage and Message are structurally compatible at runtime; pi-agent-core
      // exports diverged nominal types so a direct cast is required.
      convertToLlm: (messages) => messages as unknown as Message[],
      afterToolCall: gitAfterToolCall,
      ...(reviewIdentityConfig ? { providerIdentity: reviewIdentityConfig } : {}),
      toolPolicy: {
        phase: 'review',
        worktreePath: repoDir,
        registry: registry.list(),
        config: {
          pathFieldsByTool: {
            ...READ_ONLY_PATH_FIELDS,
            ...gitToolPolicyConfig.pathFieldsByTool,
            ...BROWSER_PATH_FIELDS,
            ...(getNativeCodeSearchConfig(options.repoDir).enabled ? CODE_SEARCH_PATH_FIELDS : {}),
          },
        },
      },
      onEvent: (event) => {
        const derived = transcriptWriter.handleEvent(event);
        if (derived) {
          transcriptEvents.push(derived);
        }
      },
      menuProvider: menuLaunchProvider.menuProvider,
      budget: reviewBudget,
      ...(taskSpend?.pricing ? { modelPricing: taskSpend.pricing } : {}),
      terminalSynthesis: {
        prompt: REVIEW_FINAL_SYNTHESIS_PROMPT,
      },
      ...(reviewSessionStreamConfig ? { sessionStreamConfig: reviewSessionStreamConfig } : {}),
    });
  } catch (error) {
    if (error instanceof ContextExhaustedError) {
      recordReviewFailureEnvelope('context-exhausted', error.message);
      return nativeReviewFailure(context, 'native-context-exhausted', error.message, [], substantiveAnalysisIdentity);
    }
    if (error instanceof ContextWindowExceededError || error instanceof ContextWindowUnverifiableError) {
      recordReviewFailureEnvelope('context-window-exceeded', error.message);
      return nativeReviewFailure(context, 'native-context-window-exceeded', error.message, [], substantiveAnalysisIdentity);
    }
    if (error instanceof ProviderIdentityMismatchError) {
      recordReviewFailureEnvelope('provider-identity-mismatch', error.message);
      return nativeReviewFailure(
        context,
        'native-provider-identity-mismatch',
        error.message,
        [],
        substantiveAnalysisIdentity,
      );
    }
    throw error;
  } finally {
    // Close review session stream and project into corpus (HOK-2076). Best-effort.
    try {
      reviewSessionStreamWriter?.writeSessionEnded({
        stopReason: loopResult?.stopReason ?? 'error',
        totalTurns: loopResult?.turnsCompleted ?? 0,
        totalToolCalls: loopResult?.toolCallsExecuted ?? 0,
        ...(loopResult
          ? { totalTokens: (loopResult.totalInputTokens ?? 0) + (loopResult.totalOutputTokens ?? 0) }
          : {}),
      });
    } catch (error) {
      console.warn(`Failed to write review session_ended event: ${(error as Error).message}`);
    }
    try {
      const capture = captureToolDecisionsFromStream({
        eventStreamPath: reviewEventStreamPath,
        repoDir,
        provider: provider.entry.providerName,
      });
      if (!capture.ok) {
        console.warn(`tool-decision capture skipped (review): ${capture.reason ?? 'unknown'}`);
      }
    } catch (error) {
      console.warn(`tool-decision capture failed (review): ${(error as Error).message}`);
    }
    // Close the browser session (if one was opened) once the review loop is
    // done. Idempotent and best-effort so any adapter shutdown noise cannot
    // mask the underlying review result.
    try {
      await browserCleanup.close();
    } catch (error) {
      console.warn(`Failed to close browser session: ${(error as Error).message}`);
    }
  }

  const deniedTools = nativeReviewDeps.extractDeniedTools(transcriptEvents);

  // HOK-3260: project prompt-cache usage and flag a run that stopped hitting
  // the cache. Detection only; never changes the review outcome.
  const reviewUsage = buildStageExecutionUsage(loopResult, String(modelConfig.provider));
  reportPromptCacheHitRate({
    repoDir: options.repoDir,
    stage: 'review',
    model: modelConfig.name ?? modelConfig.id,
    usage: reviewUsage,
  });

  // Classify the terminal cause and record the typed failure envelope BEFORE
  // cleanup runs — cleanup can erase process/session context, so the transcript
  // path and loop state must be captured first (HOK-3064). Ordering:
  // classify → write envelope → cleanup → stage result. The category/description
  // computation is preserved exactly; only the envelope write is added ahead of
  // the existing cleanup + stage-result path.
  let terminalCategory = '';
  let terminalDescription = '';
  // HOK-3362: the one budget fact. A budget stop is classified from it before
  // any error text; the review-result category stays `native-review-timeout`
  // because the HOK-3019 escalating review budget keys on it.
  const budgetExhausted: BudgetExhaustedFact | null = budgetExhaustionFromLoop(loopResult, reviewBudget, { transcriptPath });
  if (budgetExhausted) {
    terminalCategory = NATIVE_REVIEW_TIMEOUT_CATEGORY;
    const reviewTimeSplit = resolveNativeStageTimeSplit(budgetExhausted, { featureDir: options.featureDir, repoDir: options.repoDir });
    terminalDescription = describeBudgetExhaustion('review', budgetExhausted, reviewTimeSplit);
    recordReviewBudgetExhaustion(budgetExhausted, reviewTimeSplit);
    if (options.featureDir) {
      try {
        await updateStageResult(options.featureDir, 'review', { budgetExhausted });
      } catch {
        // The envelope already carries the fact; never mask the review failure.
      }
    }
  } else if (loopResult.stopReason !== 'stop') {
    const providerErrorMessage = loopResult.stopReason === 'error'
      ? finalProviderErrorMessage(loopResult)
      : '';
    const providerErrorKind = loopResult.providerError?.kind
      ?? (providerErrorMessage ? classifyProviderError(providerErrorMessage).kind : undefined);
    const providerDescription = providerErrorMessage
      ? `${providerErrorKind ?? 'provider-unknown-error'}: ${providerErrorMessage}`
      : '';
    terminalCategory = providerErrorKind
      ? reviewFailureCategoryForProviderErrorKind(providerErrorKind)
      : 'native-review-failed';
    terminalDescription = providerDescription || stopReasonDescription(loopResult.stopReason);
    recordReviewFailureEnvelope(
      stageFailureCauseForStopReason(loopResult.stopReason, providerErrorKind),
      terminalDescription,
      {
        stopReason: loopResult.stopReason,
        ...(providerErrorKind ? { providerErrorKind } : {}),
      },
    );
  }

  const cleanupReason = cleanupReasonForStopReason(loopResult.stopReason);
  if (cleanupReason) {
    const cleanupReport = await runCleanup(cleanupTracker, {
      worktreePath: repoDir,
      reason: cleanupReason,
    });
    transcriptWriter.writeCleanupReport(cleanupReport);
    if (options.featureDir) {
      const reviewFailureStatus = cleanupReason === 'aborted' ? 'aborted' : 'failed';
      // HOK-3498: the failure exit records the resolver's executed-model
      // record; the stop reason is stage `failureReason`, never evidence.
      const truth = await resolveStageExecutionTruth({
        featureDir: options.featureDir,
        stage: 'review',
        status: reviewFailureStatus,
        worktreePath: repoDir,
        branchName: context.metadata.branch,
        repoDir: options.repoDir,
        existing: await readStageResult({ featureDir: options.featureDir, stage: 'review' }),
        agentHint: 'native',
        flags: {
          model: modelConfig.name ?? modelConfig.id,
          'intended-model': requestedAnalysisModel ?? modelConfig.name ?? modelConfig.id,
        },
        evidenceFacts: piRuntimeVersionsField(),
      });
      await updateStageResult(options.featureDir, 'review', {
        status: reviewFailureStatus,
        finishedAt: new Date().toISOString(),
        agent: 'native',
        model: modelConfig.name ?? modelConfig.id,
        intendedModel: truth.intendedModel,
        executedModel: truth.executedModel,
        executionEvidence: truth.executionEvidence,
        modelAttributionEligible: truth.modelAttributionEligible,
        ...(truth.modelAttributionIneligibleReason
          ? { modelAttributionIneligibleReason: truth.modelAttributionIneligibleReason }
          : {}),
        notes: `Native review stopped with ${loopResult.stopReason}; cleanup decision ${cleanupReport.cleanupDecision}.`,
        failureReason: loopResult.stopReason,
        artifacts: {
          type: 'review',
          failureCategory: terminalCategory,
          verdict: 'error',
          reviewToolError: terminalDescription,
          missingReviewEvidence: true,
          evidence: 'missing-review-verdict',
          ...nativeReviewMetadata,
          usage: reviewUsage,
        },
        finalTreeState: cleanupReport.finalTreeState,
        cleanupDecision: cleanupReport.cleanupDecision,
        cleanupReport,
      });
    }
  }

  if (loopResult.stopReason !== 'stop') {
    if (terminalCategory === NATIVE_REVIEW_TIMEOUT_CATEGORY) {
      return nativeReviewNoEvidenceFailure(
        context,
        terminalCategory,
        terminalDescription,
        deniedTools,
        substantiveAnalysisIdentity,
        {
          ...nativeReviewMetadata,
          nativeLoopStopReason: loopResult.stopReason,
          ...(budgetExhausted ? { budgetExhausted } : {}),
        },
      );
    }
    return nativeReviewFailure(context, terminalCategory, terminalDescription, deniedTools, substantiveAnalysisIdentity);
  }

  const responseText = nativeReviewDeps.extractFinalAssistantText(loopResult.messages);
  if (responseText.trim() === '') {
    recordReviewFailureEnvelope(
      'model-protocol',
      'Native review returned an empty final assistant message.',
      { stopReason: loopResult.stopReason },
    );
    // HOK-3169: a malformed/empty final response is a model-protocol failure,
    // not a substantive verdict. Route through the no-evidence shape so the
    // ready gate recognizes it as infra and consumes the bounded
    // `review-infra-recovery` bucket instead of terminalizing the task.
    return nativeReviewNoEvidenceFailure(
      context,
      'native-review-malformed-response',
      'Native review returned an empty final assistant message.',
      deniedTools,
      substantiveAnalysisIdentity,
      {
        ...nativeReviewMetadata,
        nativeLoopStopReason: loopResult.stopReason,
      },
    );
  }

  try {
    const result = parseNativeReviewResponse(responseText, context, options.operatingMode ?? 'normal');
    // A successful review supersedes any stale envelope from a prior terminal
    // attempt so a later success is never misread as a failure (HOK-3064).
    if (options.featureDir) {
      try {
        deleteStageFailureEnvelope(options.featureDir, 'review');
      } catch {
        // Best-effort cleanup; never fail a successful review on unlink.
      }
    }
    result.metadata = {
      ...result.metadata,
      deniedTools,
      ...nativeReviewMetadata,
    };
    result.substantiveAnalysisIdentity = substantiveAnalysisIdentity;
    result.usage = reviewUsage;
    return result;
  } catch (error) {
    const description = `Native review returned malformed response: ${(error as Error).message}`;
    recordReviewFailureEnvelope('model-protocol', description, { stopReason: loopResult.stopReason });
    // HOK-3169: see the empty-response branch above — a parse failure is a
    // protocol failure, not a substantive verdict, so the artifact must be
    // the no-evidence shape that the ready gate's infra bucket recognizes.
    return nativeReviewNoEvidenceFailure(
      context,
      'native-review-malformed-response',
      description,
      deniedTools,
      substantiveAnalysisIdentity,
      {
        ...nativeReviewMetadata,
        nativeLoopStopReason: loopResult.stopReason,
      },
    );
  }
}

export const nativeReviewTestUtils = {
  buildReviewToolRegistry,
  extractDeniedTools,
  extractFinalAssistantText,
  setGetNativeProviderApiKey(fn: typeof nativeReviewDeps.getNativeProviderApiKey) {
    nativeReviewDeps.getNativeProviderApiKey = fn;
  },
  setRunWavemillLoop(fn: typeof nativeReviewDeps.runWavemillLoop) {
    nativeReviewDeps.runWavemillLoop = fn;
  },
  setSelectReviewProvider(fn: typeof nativeReviewDeps.selectReviewProvider) {
    nativeReviewDeps.selectReviewProvider = fn;
  },
  setResolveNativeReviewAdapter(fn: typeof nativeReviewDeps.resolveNativeReviewAdapter) {
    nativeReviewDeps.resolveNativeReviewAdapter = fn;
  },
  resetDeps() {
    nativeReviewDeps.extractDeniedTools = extractDeniedTools;
    nativeReviewDeps.extractFinalAssistantText = extractFinalAssistantText;
    nativeReviewDeps.getNativeProviderApiKey = getNativeProviderApiKey;
    nativeReviewDeps.loadNativeReviewPrompt = loadNativeReviewPrompt;
    nativeReviewDeps.registerNativeReviewRuntime = registerNativeReviewRuntime;
    nativeReviewDeps.resolveNativeReviewAdapter = resolveNativeReviewAdapter;
    nativeReviewDeps.runWavemillLoop = runWavemillLoop;
    nativeReviewDeps.selectReviewProvider = selectReviewProvider;
  },
};
