/**
 * Eval scoring rubric and data schema for the wavemill eval system.
 *
 * Defines a 0–1 scoring rubric that maps autonomous task outcomes to
 * human-readable bands, plus the {@link EvalRecord} type that captures
 * a complete eval result.
 *
 * ## Schema Changelog
 *
 * - **1.0.0**: Initial schema with core eval fields
 * - **1.1.0**: Added `pricingSnapshot` field (HOK-858) to capture pricing
 *   table snapshot at time of evaluation, enabling cost normalization when
 *   pricing changes over time
 * - **1.2.0**: Added `promptArtifacts` field (HOK-1003) to track prompt
 *   template versions and hashes for GEPA training signal attribution
 * - **1.3.0**: Added `stageOutcomes` field (HOK-1004) to capture per-stage
 *   quality attribution scores (expansion, plan, implementation, review) and
 *   routing outcome metadata for GEPA training
 * - **1.4.0**: Added `taskDescriptor` field (HOK-1120) to capture generalizable
 *   task features for router training, including heuristic signals, learned
 *   signals, constraints, per-stage model assignments, and outcomes
 * - **1.5.0**: `timeSeconds` now records actual wall-clock duration computed
 *   from task-branch git history instead of always remaining `0` (HOK-1329)
 * - **1.6.0**: Added optional `fallbackEvent` metadata for cross-model quota
 *   fallback attribution (HOK-1336)
 * - **1.7.0**: Added optional `budgetViolated` and `budgetViolationDetails`
 *   fields to track cost budget constraint violations during routing (HOK-1350)
 * - **1.8.0**: Added optional `manifestRef` for per-run resource manifest
 *   attribution (HOK-1378)
 * - **1.9.0**: Added optional `planCritique` to capture explicit planning
 *   quality dimensions from the eval judge (HOK-1391)
 * - **1.10.0**: Added optional `resourceSelections` for governed runtime
 *   prompt/router artifact attribution (HOK-1380), and `rubricEval` field
 *   (HOK-1406) to capture per-criterion rubric scores as durable training
 *   signal; includes rubric version for forward compatibility and
 *   determinative boundary classification
 * - **1.11.0**: Added optional `rubricCriteria` array to `StageScore`
 *   (HOK-1407) to persist per-stage structured criteria from the eval judge;
 *   enables higher-fidelity GEPA attribution and per-criterion failure analysis
 * - **1.12.0**: Added optional `rubric_provenance` field (HOK-1408) to mark
 *   whether rubric data came directly from the judge, was backfilled, or is
 *   explicitly absent on legacy records
 * - **1.13.0**: Added optional `rubric` section to `TaskDescriptor`
 *   (HOK-1409) to propagate rubric-derived features (criterion count, mean
 *   score, per-criterion scores, determinative boundary) into privacy-safe
 *   descriptor data for router training
 * - **1.14.0**: Added optional `provider` and `endpoint` metadata for
 *   Claude-compatible provider attribution (HOK-1485), plus optional
 *   eligibility diagnostics fields to `EvalRecord` (HOK-1492) so training
 *   and budget-export consumers can inspect stable ineligibility reasons
 *   without silently dropping rows
 * - **1.15.0**: Added optional Wavemill router benchmark output fields to
 *   `EvalRecord` (HOK-1507), including
 *   `workflow_success_rate_under_budget`, structured router diagnostics, and
 *   scorer/policy attribution metadata
 * - **1.16.0**: Added optional `challengeRouteContext` field to `EvalRecord`
 *   (HOK-1515) so challenge evals retain both bootstrap and expanded routing
 *   provenance when participant selection is refreshed or preserved
 * - **1.17.0**: Added optional `nonRewardReason` field to `EvalRecord`
 *   (HOK-1499) so submission and validation flows can surface a stable,
 *   user-readable reason when a record is not reward eligible
 * - **1.18.0**: Added optional `routeProvenance` field to `EvalRecord`
 *   (HOK-1517) so eval artifacts retain bootstrap, expanded, and active
 *   execution route attribution for operator-facing comparisons
 * - **1.19.0**: Added explicit budget eligibility diagnostics (HOK-1497),
 *   including `budgetEvalEligibilityError` and a stable missing-budget code.
 * - **1.20.0**: Added optional `enrichmentDiagnostics` field to `EvalRecord`
 *   (HOK-1495) so shared eval enrichment paths can surface missing metadata
 *   inputs instead of silently omitting them
 * - **1.21.0**: Expanded optional `routeProvenance` artifact metadata
 *   (HOK-1551) to preserve planner/planDepth, artifact identity, router mode,
 *   and expected route metrics for replay/training joins
 * - **1.22.0**: Added optional machine-readable router policy/schema metadata
 *   on `routingDecision` (HOK-1552) so evals can attribute live router paths
 *   without inferring from free text
 * - **1.23.0**: Added optional `routePrediction` and `routeCalibration`
 *   fields plus router calibration diagnostics (HOK-1553) so eval artifacts
 *   can compare router expectations to actual workflow outcomes
 * - **1.24.0**: Added optional `routing` role-level resolved-model decisions
 *   (HOK-1632) for planner/coder/reviewer launch attribution
 * - **1.24.0**: Added optional `failureReason` and `promptSizeDiagnostic`
 *   fields so oversized eval prompts can fail fast before judge invocation
 *   with component byte-size diagnostics.
 * - **1.25.0**: Added optional `executedPlanning` provenance so eval records
 *   preserve the actual planning agent/model from `.planning-result.json`
 *   separately from bootstrap, expanded, and active route recommendations.
 * - **1.26.0**: Added optional `phaseDurationsSeconds` so eval records retain
 *   per-phase wall-clock durations computed from workflow result artifacts.
 * - **1.27.0**: `timeSeconds` now accepts `null` so eval records can preserve
 *   indeterminate wall-clock duration instead of coercing unknown time to `0`
 * - **1.42.0**: Added `pr_diff_unavailable` fast-fail records and
 *   `eval_fast_failed` eligibility diagnostics so unseen PR diffs are not
 *   scored or exported as reward data.
 *   (HOK-1926)
 * - **1.43.0**: Added the optional `modelIdentityAttribution` observation
 *   snapshot and the `provisional_model_identity` eligibility reason so evals
 *   that executed a provisional-identity model are held out of training and
 *   budget evaluation. Additive; legacy rows without attribution still
 *   validate. (HOK-2858)
 * - **1.44.0**: Added the `unknown_attribution` intervention type. Manual-edit
 *   detection on wavemill-managed branches now classifies commits against
 *   recorded agent activity windows instead of presuming every commit is
 *   agent-authored; when no attribution evidence exists it records this type
 *   rather than silently returning zero interventions. Additive. (HOK-2894)
 * - **1.45.0**: Added optional `evaluatedPrHeadSha`, the authoritative pull
 *   request head evaluated by a challenge eval. Historical rows remain valid;
 *   consumers may only derive this from immutable verification telemetry.
 *   (HOK-2949)
 * - **1.46.0**: Added the challenge validity contract for P2.4e (HOK-2968):
 *   optional `deliveryVerdict`, `stageAttribution`, `forkIdentity` and
 *   `reviewExecutedIdentity` on EvalRecord and ChallengeComparison, plus
 *   the StageAttributionReasonCode enum. Additive; legacy records without
 *   these fields still validate.
 * - **1.47.0**: Added optional `executionEconomics` — a versioned,
 *   provider-independent execution-economics record normalized from Claude
 *   Code and Codex session telemetry (per-turn model switches, subagent
 *   lineage, trigger source, token/cache/reasoning usage, actual vs estimated
 *   cost with provenance, and record/field-level coverage). Missing or
 *   unpriced values are `null`, never `0`. Local-only: not projected to
 *   Hokusai submissions. Additive; legacy records without this field still
 *   validate. (HOK-2958)
 * - **1.48.0**: Added the S1 Static feature group to
 *   `StaticAnalysisOutcome` (HOK-2806): `type_errors`, `lint_errors`,
 *   `build_ok`, `complexity_delta` plus provenance `build_evidence` and
 *   `complexity_metric`. Snake_case is deliberate — names come verbatim from
 *   the frozen `candidate_features/v1` contract (Arbiter S1). Null means the
 *   documented evidence was unavailable; `0`/`false` are observed values, not
 *   defaults. Legacy `lintDelta`/`typecheckPassed`/`securityFindingsDelta`
 *   remain and are unrelated to the S1 fields (they were CI-name pattern
 *   matches). Additive; legacy records still validate.
 * - **1.49.0**: Added optional `task_scorer_result` shadow-mode prediction
 *   metadata for HOK-2845. Additive; omitted or null when scoring fails.
 * - **1.50.0**: Added optional shadow-only
 *   `subagent_model_economics_policy` report metadata and
 *   `subagent_model_economics_shadow` router measurement policy (HOK-2959).
 *   Additive; evaluators may emit dry-run economics without mutating launch
 *   configuration or route artifacts.
 * - **1.28.0**: Added optional `quarantine_reason` and write-time eval corpus
 *   validation for `taskDescriptor`, non-empty `models_available`, and
 *   canonical reviewer/stage model IDs (HOK-2072); expanded
 *   `$defs.RouteArtifact` (HOK-2071) to accept all
 *   route-artifact fields that Wavemill emits (`planner`, `planDepth`,
 *   `artifactPath`, `artifactHash`, `inputHash`, `source`, `cacheHit`,
 *   `routeSource`, `routerMode`, `routingMode`, `expectedMetrics`). Old
 *   `RouteArtifact` mirrored an early stale snapshot that never got updated
 *   to match `ChallengeRouteArtifact`.
 * - **1.29.0**: Added optional `traceId` field (HOK-2259) so eval records can
 *   be joined to the task lifecycle event stream in `trace.jsonl`.
 * - **1.30.0**: Added optional `featureOutcomeDiagnostics` field (HOK-2262) so
 *   eval records retain feature-outcome artifact presence, validity, source
 *   hash, normalized fields, and eligibility diagnostics; eval/export paths
 *   can distinguish ineligible-due-to-missing-outcome from
 *   ineligible-due-to-failed-outcome without changing existing reconstruction
 *   logic. New `EligibilityErrorCode` values: `missing_feature_outcome`,
 *   `invalid_feature_outcome`, `failed_feature_outcome`.
 * - **1.31.0**: Added optional `challengeStageEval` field (HOK-2374) so
 *   challenge evals can persist planner/reviewer stage evidence with direct
 *   vs inferred provenance for challenge comparisons.
 * - **1.32.0**: Added optional `attempted_model` and `model_alias` fields
 *   (HOK-2234) so eval records preserve the model actually attempted
 *   pre-fallback and its Wavemill alias for launch-priority coverage
 *   diagnostics.
 * - **1.33.0**: Added challenge execution contract fields (HOK-2575)
 *   so invalid challenge runs are excluded from reward/training attribution.
 * - **1.34.0**: Added optional native workflow-cost attribution coverage
 *   metadata (HOK-2597) to distinguish known zero cost from unavailable usage
 *   or pricing without changing legacy numeric workflowCost semantics.
 *   Synchronized challenge execution fields into the
 *   authoritative JSON Schema and canonicalized challenge provenance loading
 *   (HOK-2598).
 * - **1.35.0**: Added optional `planningExecutionOutcome` capturing native
 *   planning terminal reason, configured bounds, observed usage, plan validity,
 *   approval readiness, and prompt provenance (HOK-2593).
 * - **1.36.0**: Expanded the canonical challenge execution-intent contract
 *   and added a strict persisted projection so runtime challenge state cannot
 *   drift away from eval JSONL validation (HOK-2610).
 * - **1.37.0**: Added optional `verificationTelemetry` for first-green CI
 *   evaluation, including local verification, first remote CI verdict,
 *   remediation, override, and lifecycle timing fields (HOK-2607).
 * - **1.38.0**: Added `recovery` intervention type for operator-recorded
 *   recovery interventions (HOK-2766).
 * - **1.39.0**: Added optional top-level `challengeStage` on eval records
 *   and `missing_challenge_stage` eligibility diagnostics so challenge pairs
 *   can be stratified by evidenced stage without defaulting unknowns to
 *   implementation (HOK-2797).
 * - **1.40.0**: Additive schema pass declaring fields for P0.2, P0.3, P0.6,
 *   and eventual `challenge.fork()` (HOK-2794): fork descriptor fields
 *   (`forkStage`, `forkCommit`, `sharedPrefix`, per-side `inheritedStages`),
 *   diff identity (`primaryDiffIdentity`, `challengerDiffIdentity`), judge
 *   provenance (`judge_model`, `judge_prompt_hash`, per-side `cost_usd`,
 *   `criterionRationales`), and no-comparison accounting (`noComparisonReason`).
 *   Added `'inherited'` to `ChallengeProvenanceSource`. No behavior change;
 *   readers must tolerate absence on historical records.
 * - **1.41.0**: Added optional `harnessId` attribution to eval records and
 *   route artifacts (HOK-2843), computed from behavior-relevant manifest
 *   resources while excluding environment/tool version churn.
 * - **1.51.0**: Added optional counterfactual/replay attribution fields for
 *   HOK-2081 (gated deterministic replay and online tool-selection
 *   exploration): `decision_source` (`'live' | 'counterfactual'`, absent ≡
 *   live), `source_decision_id` linking a counterfactual row to its live
 *   source, `replay_fidelity` in `[0, 1]`, `replay_non_fidelity_reasons`
 *   (stable machine-readable codes), and `policy_source` (free-form
 *   exploration-policy provenance tag). Additive; legacy rows without these
 *   fields still validate.
 * - **1.54.0**: Added optional `taskCostSummary` — shadow `@hokusai/core`
 *   `TaskCostSummaryV1` records (one per harness) computed by the SDK
 *   task-cost bridge behind a shadow switch (HOK-3075; the switch was retired
 *   in HOK-3077, when the SDK became the only cost engine). Legacy
 *   `workflowCost` / `workflowCostAttribution` /
 *   `executionEconomics` / `pricingSnapshot` are unchanged and stay
 *   authoritative. Local-only: not projected to Hokusai submissions.
 *   Additive; legacy records without this field still validate.
 * - **1.55.0**: Added optional `correctionProvenance` (HOK-3321) so an
 *   explicit recovery tool can append a re-attested copy of an invalid eval
 *   record that names the original row via `supersedes.evalId`. The original
 *   invalid row is never rewritten or deleted. Additive; legacy records
 *   without this field still validate.
 * - **1.56.0**: HOK-3328 — `workflowCost` is the `@hokusai/costs` cross-harness
 *   total over the sessions recorded in `.session-ownership.jsonl`. Added
 *   optional `workflowCostByHarness`, `workflowCostByKind`,
 *   `workflowCostUnreliable`, attribution source `multi`, and
 *   `executionEconomics[].sessions[].stageRole.kind` with confidences
 *   `launch_record` / `unowned`. Additive; legacy records still validate.
 * - **1.57.0**: HOK-3362 — optional `budgetExhaustions[]`: every native stage
 *   attempt that stopped on a budget reason, with the one typed
 *   `BudgetExhaustedFact` and the fault class derived from it.
 *   `PlanningTerminalReason` gains `token_limit` / `cost_limit`. Additive;
 *   legacy records still validate.
 * - **1.58.0**: HOK-3380 — `budgetExhaustions[].timeSplit`: the
 *   `nativeStageTimeSplit/v1` derivation resolved from the fact's
 *   `sessionStream` pointer, so Hokusai sees model time separately from
 *   harness tool time. `BudgetExhaustedFact.progress.providerWaitMs` is
 *   legacy (never written, ignored on read); `BudgetExhaustedFact` gains
 *   optional `sessionStream`. Additive; legacy records still validate.
 * - **1.59.0**: HOK-3390 — `constraints.budgetSource`,
 *   `taskDescriptor.constraints.budget_source` and
 *   `budgetViolationDetails.budgetSource` record where `maxCostUsd` came from
 *   (`request | issue-override | repo-config | default`), so training can
 *   treat a defaulted budget as missing instead of a real constraint.
 *   Additive; legacy records without the field still validate.
 * - **1.62.0**: HOK-3476 — added optional `attemptLineage` to carry the SDK
 *   `task_attempt/v1` run/stage-attempt refs (`attempt-identity.ts`) a stage
 *   launch minted, so compare-prs/Hokusai joins can use concrete attempt
 *   identity instead of timestamp/head heuristics. Additive; legacy records
 *   without the field still validate and their lineage reads as unknown.
 * - **1.61.0**: HOK-3495 — retain observed OpenRouter host/billing evidence per owned native turn.
 * - **1.60.0**: HOK-3382 — the model-time budget is named for what it
 *   measures. `budgetExhausted.kind` gains `model_time` and `stopReason`
 *   gains `model_time_limit` (the `wall_clock*` spellings stay accepted for
 *   historical rows); planning bounds gain `maxModelTimeMs`
 *   (`maxWallClockMs` stays as a deprecated alias). Additive.
 *
 * @module eval-schema
 */

import type { ModelPricing } from './pricing/model-pricing.ts';
import type { ModelEvidencePolicy, ModelIdentityStatus, ModelSelector, RegistryTaskType } from './model-registry.ts';
import type { RuntimeResourceSelection } from './resource-selection.ts';
import type {
  ChallengeExecutionAttestation,
  ChallengeExecutionIntentProjection,
  DeliveryVerdict,
  ForkIdentity,
  InvalidChallengeReason,
  ReviewExecutedIdentitySet,
  StageAttribution,
} from './challenge-execution-contract.ts';
import type { ChallengeRoutingMeta } from './challenge-comparison.ts';
import type { ChallengeStage } from './challenge-mode.ts';
import type { TaskCostSummaryV1, TaskAttemptRef } from './sdk-task-cost/contract.ts';
import type { StageRoutes } from './route-override-record.ts';
import type { BudgetExhaustedFact } from './native-agent/budget-exhaustion.ts';
import type { NativeStageTimeSplit } from './native-agent/stage-time-split.ts';
import type { BudgetSource } from './budget-source.ts';
import type { ArmFaultClass } from './arm-failure-taxonomy.ts';

/**
 * One native stage attempt that ran out of budget (HOK-3362). `faultClass` is
 * derived from `fact` (and, since 1.58.0, `timeSplit`) by `classifyArmFault`
 * when the record is built.
 *
 * @since 1.57.0
 */
export interface EvalBudgetExhaustion {
  stage: 'planning' | 'coding' | 'review';
  /** 1-based attempt position among the stage's recorded attempts. */
  attempt: number;
  /** Executed model when proven, else the launch model; null when neither is recorded. */
  model?: string | null;
  fact: BudgetExhaustedFact;
  faultClass: ArmFaultClass;
  /**
   * The transcript time split resolved from `fact.sessionStream` (HOK-3380).
   * Absent when no stream pointer was recorded or the transcript could not be
   * found — the fault class then falls back to the "missing input" rules.
   *
   * @since 1.58.0
   */
  timeSplit?: NativeStageTimeSplit | null;
}

/**
 * Current eval schema version for newly emitted records.
 *
 * @since 1.44.0 added unknown_attribution intervention type (HOK-2894)
 */
export const SCHEMA_VERSION = '1.62.0';

/**
 * Machine-readable exploration source for an eval row.
 *
 * Absent field is equivalent to `'live'` for backwards compatibility with
 * every EvalRecord produced before HOK-2081.
 *
 * @since 1.51.0
 */
export type EvalDecisionSource = 'live' | 'counterfactual';

/**
 * Stable machine-readable reasons a replay did not achieve fidelity 1.0.
 *
 * Additive over time: readers must tolerate unknown codes rather than fail.
 * Weights live in `shared/lib/native-agent/deterministic-replay.ts` under the
 * `FIDELITY_WEIGHTS` constant.
 *
 * @since 1.51.0
 */
export type ReplayNonFidelityReason =
  | 'WORKING_TREE_MISMATCH'
  | 'EVENT_STREAM_DIVERGENCE'
  | 'TOOL_RESULT_HASH_MISMATCH'
  | 'NONDETERMINISTIC_TIME_LEAK'
  | 'ENV_MISMATCH'
  | 'NETWORK_ATTEMPT'
  | 'HERMETICITY_VIOLATION'
  | 'CHECKPOINT_CORRUPT';

export type RoutingRole = 'planner' | 'coder' | 'reviewer';

export interface ModelIdentityObservation {
  alias: string;
  providerId?: string;
  identityStatus: ModelIdentityStatus;
  identityRevision: number;
  fingerprint: string;
  evidencePolicy: ModelEvidencePolicy;
}

export interface ModelIdentityAttribution {
  observedAt: string;
  roles: Partial<Record<RoutingRole, ModelIdentityObservation>>;
  provisionalRoles: RoutingRole[];
  candidateOnlyProvisional: string[];
  finalization?: {
    promotedAt: string;
    manifestId: string;
    fromRevision: number;
    toRevision: number;
    observedAlias: string;
    finalAlias: string;
  };
}

export interface ResolvedModelRoutingDecision {
  role: RoutingRole;
  requestedSelector: ModelSelector;
  resolvedModelId: string;
  sourceLayer: string;
  resolutionSource?: string;
  fallbackReason?: string;
  timestamp?: string;
}

export type EvalRouting = Partial<Record<RoutingRole, ResolvedModelRoutingDecision>>;

export type TaskScorerDecision = 'run' | 'expand' | 'split' | 'return';

export interface EvalTaskScorerResult {
  decision: TaskScorerDecision;
  confidence: number;
  explanation: string;
  model_version: string;
}

export interface EvalExecutedPlanning {
  agent?: string;
  model?: string;
  status?: 'running' | 'awaiting_user' | 'completed' | 'aborted' | 'failed';
  source?: '.planning-result.json';
}

/**
 * Stable terminal/failure reason for native planning.
 *
 * Mirrors `PlanningFailureReason` from `native-agent/planning-guards.ts` while
 * keeping the eval schema decoupled from native-agent internals.
 */
export type PlanningTerminalReason =
  | 'turn_limit'
  | 'tool_call_limit'
  /** @since 1.60.0 (HOK-3382) - the model-time budget; `wall_clock_limit` is the deprecated pre-rename spelling, still parsed. */
  | 'model_time_limit'
  | 'wall_clock_limit'
  /** @since 1.57.0 (HOK-3362: every budget stop reason) */
  | 'token_limit'
  | 'cost_limit'
  | 'tool_stagnation'
  | 'invalid_final_plan'
  | 'empty_final_plan'
  | 'aborted'
  | 'error';

export interface PlanningExecutionBounds {
  maxTurns?: number;
  maxToolCalls?: number;
  /** @since 1.60.0 (HOK-3382) - model-attributable time budget. */
  maxModelTimeMs?: number;
  /** @deprecated pre-rename spelling, still parsed for historical rows. */
  maxWallClockMs?: number;
}

export interface PlanningExecutionUsage {
  turnsCompleted?: number;
  toolCallsExecuted?: number;
  wallClockMs?: number;
  /** Model-attributable elapsed time, excluding paused harness tool execution. */
  modelTimeMs?: number;
  totalInputTokens?: number;
  totalOutputTokens?: number;
  totalCostUsd?: number;
}

export interface PlanningPromptProvenance {
  id: string;
  version: string;
}

export interface PlanningExecutionOutcome {
  agent?: string;
  model?: string;
  status?: 'running' | 'awaiting_user' | 'completed' | 'aborted' | 'failed';
  /** Stable terminal/failure reason; null/absent when status is not a failure. */
  failureReason?: PlanningTerminalReason | null;
  /** Whether a syntactically/structurally valid final plan artifact was produced. */
  planArtifactValid?: boolean;
  /**
   * Planning-stage completion gate: true only when planning finished within
   * configured bounds and produced a valid plan that reached the approval-ready
   * (`awaiting_user`) state. Plan-quality scoring remains downstream.
   */
  approvalReady?: boolean;
  bounds?: PlanningExecutionBounds;
  usage?: PlanningExecutionUsage;
  promptRef?: PlanningPromptProvenance;
  source?: '.planning-result.json';
}

export type VerificationTelemetryContractSource = 'github-enforced' | 'explicit' | 'default';
export type VerificationTelemetryLocalFailureCategory =
  | 'lint'
  | 'test'
  | 'build'
  | 'type'
  | 'custom'
  | 'unknown';
export type VerificationTelemetryRemoteFailureCategory =
  | VerificationTelemetryLocalFailureCategory
  | 'deploy';

export interface VerificationTelemetryContract {
  source: VerificationTelemetryContractSource;
  version: string;
}

export interface VerificationTelemetryCheckedShas {
  head: string;
  base: string;
}

export interface VerificationTelemetryLocalExecution {
  ran: boolean;
  passed: boolean;
  command_count?: number;
  first_failure_index?: number;
  first_failure_fingerprint?: string;
  first_failure_category?: VerificationTelemetryLocalFailureCategory;
  total_duration_ms?: number;
  command_durations_ms?: number[];
  timed_out?: boolean;
}

export interface VerificationTelemetryCIVerdict {
  ran?: boolean;
  passed?: boolean;
  passed_before_merge?: boolean;
  check_count?: number;
  first_failure_check?: string;
  first_failure_category?: VerificationTelemetryRemoteFailureCategory;
  first_failure_fingerprint?: string;
  remote_only_failure?: boolean;
}

export interface VerificationTelemetryRemediation {
  local_attempt_count?: number;
  local_remediation_outcome?: 'fixed' | 'abandoned' | 'override' | 'none';
  remote_fix_required?: boolean;
  remote_fix_commits?: number;
  remote_fix_outcome?: 'fixed' | 'reverted' | 'abandoned';
}

export interface VerificationTelemetryOperatorOverride {
  applied?: boolean;
  reason?: string;
  timestamp?: string;
}

export interface VerificationTelemetryTimeline {
  local_start?: string;
  local_end?: string;
  pr_created?: string;
  remote_ci_start?: string;
  remote_ci_first_green?: string;
  pr_merged?: string;
}

/**
 * Additive first-green CI telemetry for pre-PR verification analysis.
 *
 * All nested sections are optional so historical eval records remain valid and
 * partial lifecycle data can be persisted before remote CI classifications are
 * available.
 */
export interface VerificationTelemetry {
  schema_version?: '1.0';
  contract?: VerificationTelemetryContract;
  checked_shas?: VerificationTelemetryCheckedShas;
  local_verification?: VerificationTelemetryLocalExecution;
  remote_ci_verdict?: VerificationTelemetryCIVerdict;
  remediation?: VerificationTelemetryRemediation;
  operator_override?: VerificationTelemetryOperatorOverride;
  timeline?: VerificationTelemetryTimeline;
}

export interface EvalPhaseDurations {
  planning?: number;
  coding?: number;
  review?: number;
  total?: number;
}

export type WorkflowCostAttributionCoverage = 'complete' | 'partial' | 'unavailable' | 'known_zero';
export type WorkflowCostAttributionReason =
  | 'missing_token_usage'
  | 'invalid_token_usage'
  | 'unpriced_model'
  | 'mixed_coverage'
  | 'provider_reported_cost'
  | 'no_pricing_data'
  | 'no_priced_sessions';

export type WorkflowCostPricingSource = 'openrouter_api' | 'local_estimate' | 'mixed';

export interface WorkflowCostAttributionModel {
  provider: string;
  modelId: string;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  totalTokens?: number;
  costUsd?: number;
  providerReportedCostUsd?: number;
  pricingSource?: WorkflowCostPricingSource;
  priced: boolean;
  reason?: WorkflowCostAttributionReason;
}

export interface WorkflowCostAttribution {
  /** The one harness that contributed, or `multi` when several did (HOK-3328). */
  source: 'native' | 'codex' | 'claude' | 'multi';
  coverage: WorkflowCostAttributionCoverage;
  reason?: WorkflowCostAttributionReason;
  sessions: number;
  turns: number;
  pricedSessions: number;
  unpricedSessions: number;
  models: WorkflowCostAttributionModel[];
}

// ────────────────────────────────────────────────────────────────
// SDK task-cost summary (HOK-3075)
// ────────────────────────────────────────────────────────────────

/**
 * A persisted `@hokusai/core` task-cost summary. An alias rather than a
 * structural copy, so an SDK contract change is a compile-time change here;
 * `$defs.TaskCostSummary` in eval-schema.json mirrors it for Ajv and is
 * drift-checked against the SDK enums (`sdk-task-cost/schema-drift.ts`).
 */
export type EvalTaskCostSummary = TaskCostSummaryV1;

// ────────────────────────────────────────────────────────────────
// Execution Economics (HOK-2958)
// ────────────────────────────────────────────────────────────────

/**
 * Version of the normalized execution-economics block. Evolves independently
 * of the eval schema; additive changes only.
 *
 * Kept in sync with `$defs.EvalExecutionEconomics` in eval-schema.json.
 */
export const EXECUTION_ECONOMICS_SCHEMA_VERSION = '1.0.0';

/** External harness the record was normalized from. */
export type ExecutionEconomicsHarness = 'claude-code' | 'codex';

/**
 * Availability of a single field or field class in the source telemetry.
 * A literal zero is only ever represented as `known_zero`; a missing or
 * unpriced value is `unavailable` (with the value itself `null`).
 */
export type FieldAvailability = 'available' | 'partial' | 'unavailable' | 'known_zero';

/** Where a session's cost figure came from (the `@hokusai/costs` report's cost source). */
export type ExecutionEconomicsCostSource = 'provider_reported' | 'local_estimate' | 'mixed' | 'none';

/**
 * Confidence tier for joining a session to Wavemill workflow evidence.
 * Since HOK-3328 writers emit only `launch_record` (the launch row named the
 * session) or `unowned` (a worktree session no launch recorded);
 * `timestamp_window` / `unattributed` survive on historical records.
 */
export type ExecutionJoinConfidence =
  | 'launch_record'
  | 'unowned'
  | 'branch_worktree'
  | 'timestamp_window'
  | 'unattributed';

/** Token usage where every unavailable dimension is `null`, never `0`. */
export interface ExecutionEconomicsTokenUsage {
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  /** thinking_tokens (Claude Code) / reasoning_output_tokens (Codex). */
  reasoningTokens: number | null;
}

/**
 * Requested / forced / resolved / executed model identity with per-field
 * provenance. Disagreements between route intent and executed evidence are
 * surfaced via `conflict` (shape mirrors `ExecutedIdentity.conflict` from
 * challenge-execution-contract.ts), never coerced.
 */
export interface ExecutionEconomicsModelIdentity {
  /** Requested selector from routing.jsonl, rendered as a string. */
  requested: string | null;
  /** Policy/pin-forced model when route artifacts carry that evidence. */
  forced: string | null;
  /** Resolved model from routing.jsonl. */
  resolved: string | null;
  /** Model actually observed in session telemetry (dominant when mixed). */
  executed: string | null;
  provenance: { requested?: string; forced?: string; resolved?: string; executed?: string };
  conflict?: { otherSource: string; otherResolvedModel?: string; detail: string };
}

/** One observed harness turn. Fields the source lacks are `null`. */
export interface ExecutionEconomicsTurn {
  /** Claude Code `uuid` / Codex `turn_id`. */
  turnId: string | null;
  /** Claude Code `parentUuid` / Codex `root_turn_id`. */
  parentId: string | null;
  /** Claude Code `isSidechain`; `null` when the source lacks lineage. */
  isSubagent: boolean | null;
  model: string | null;
  timestamp: string | null;
  usage: ExecutionEconomicsTokenUsage;
  usageCoverage: FieldAvailability;
  actualCostUsd: number | null;
}

/** Trigger-source evidence with provenance and availability. */
export interface ExecutionEconomicsTriggerSource {
  value: string | null;
  provenance: string;
  availability: FieldAvailability;
}

/** Stage/subagent role join evidence with explicit confidence. */
export interface ExecutionEconomicsStageRole {
  /** Canonical stage the session worked for; `null` for non-stage kinds. */
  value: 'planning' | 'coding' | 'review' | null;
  /**
   * Launch kind from `.session-ownership.jsonl` (`planning`, `coding`,
   * `review`, `ready-remediation`, `conflict-resolution`, `ci-fix`,
   * `native-arm`, `helper:<purpose>`), or `operator` for an unowned session.
   * Absent on records written before HOK-3328.
   *
   * @since 1.56.0
   */
  kind?: string;
  confidence: ExecutionJoinConfidence;
  evidence: string | null;
}

/** One normalized external harness session. */
export interface ExecutionEconomicsSession {
  /** Pseudonymous source session UUID (local join key only). */
  sessionId: string;
  rootSessionId: string | null;
  /** Observed harness version (`version` entry field / `cli_version`). */
  harnessVersion: string | null;
  triggerSource: ExecutionEconomicsTriggerSource;
  stageRole: ExecutionEconomicsStageRole;
  models: ExecutionEconomicsModelIdentity;
  /** Real turns observed in the source, before any cap. */
  turnCount: number;
  /** Bounded per-turn detail (see `turnsTruncated`). */
  turns: ExecutionEconomicsTurn[];
  turnsTruncated: boolean;
  /** Consecutive same-model turn runs; survives turn truncation. */
  modelSegments: Array<{ model: string; turnCount: number }>;
  /** Session-level usage totals. */
  usage: ExecutionEconomicsTokenUsage;
  actualCostUsd: number | null;
  estimatedCostUsd: number | null;
  costSource: ExecutionEconomicsCostSource;
  /** Pricing table provenance when `estimatedCostUsd` is present. */
  pricingRevision: string | null;
  pricingTimestamp: string | null;
  /** Record-level coverage for this session. */
  coverage: WorkflowCostAttributionCoverage;
  /** Availability per field class (triggerSource, reasoningTokens, …). */
  fieldAvailability: Record<string, FieldAvailability>;
  /** Source-version / missing-field notes; never a parse failure. */
  diagnostics: string[];
}

/**
 * Versioned, provider-independent execution-economics record for one
 * external harness, joined to Wavemill route/stage evidence. Local-only;
 * excluded from Hokusai submissions by the allowlist projection.
 */
export interface EvalExecutionEconomics {
  /** {@link EXECUTION_ECONOMICS_SCHEMA_VERSION} at write time. */
  schemaVersion: string;
  /** Parsing contract implemented, e.g. 'claude-code/1' | 'codex/1'. */
  providerContractVersion: string;
  harness: ExecutionEconomicsHarness;
  /** Discovery-level join predicates that selected these sessions. */
  joinEvidence: { issueId: string | null; branch: string | null };
  sessions: ExecutionEconomicsSession[];
  /** Actual session records (not per-model aggregates). */
  sessionCount: number;
  /** Actual turn records (not per-model aggregates). */
  turnCount: number;
  coverage: WorkflowCostAttributionCoverage;
  collectedAt: string;
}

// ────────────────────────────────────────────────────────────────
// Scoring Rubric
// ────────────────────────────────────────────────────────────────

/**
 * A single band in the scoring rubric.
 *
 * Each band covers a contiguous range of the 0–1 score space.
 * `min` is inclusive and `max` is inclusive.
 */
export interface ScoreBand {
  /** Human-readable label for this band (e.g. "Full Success") */
  readonly label: string;
  /** Lower bound of the band (inclusive) */
  readonly min: number;
  /** Upper bound of the band (inclusive) */
  readonly max: number;
  /** Plain-language description of what qualifies for this band */
  readonly description: string;
}

/**
 * The five scoring bands that partition the 0.0–1.0 range.
 *
 * | Band              | Range     | Meaning |
 * |-------------------|-----------|---------|
 * | Failure           | 0.0–0.1   | Task not completed; fundamental misunderstanding or no meaningful output |
 * | Partial           | 0.2–0.4   | Some progress but major gaps remain; output is not usable without significant rework |
 * | Assisted Success  | 0.5–0.7   | Task completed with notable human intervention; core goal achieved but required guidance |
 * | Minor Feedback    | 0.8–0.9   | Task completed with minor corrections; output was nearly autonomous |
 * | Full Success      | 1.0       | Task completed autonomously with no human intervention; output is production-ready |
 */
export const SCORE_BANDS = [
  {
    label: 'Failure',
    min: 0.0,
    max: 0.1,
    description:
      'Task not completed; fundamental misunderstanding or no meaningful output.',
  },
  {
    label: 'Partial',
    min: 0.2,
    max: 0.4,
    description:
      'Some progress but major gaps remain; output is not usable without significant rework.',
  },
  {
    label: 'Assisted Success',
    min: 0.5,
    max: 0.7,
    description:
      'Task completed with notable human intervention; core goal achieved but required guidance.',
  },
  {
    label: 'Minor Feedback',
    min: 0.8,
    max: 0.9,
    description:
      'Task completed with minor corrections; output was nearly autonomous.',
  },
  {
    label: 'Full Success',
    min: 1.0,
    max: 1.0,
    description:
      'Task completed autonomously with no human intervention; output is production-ready.',
  },
] as const satisfies readonly ScoreBand[];

/** Union of all valid score band labels */
export type ScoreBandLabel = (typeof SCORE_BANDS)[number]['label'];

/**
 * Map a numeric score (0–1) to its rubric band.
 *
 * Scores that fall between defined bands are rounded to the nearest band.
 * Scores outside 0–1 throw a RangeError.
 *
 * @param score - A number between 0 and 1 (inclusive)
 * @returns The matching {@link ScoreBand}
 * @throws {RangeError} If score is outside the 0–1 range
 *
 * @example
 * ```ts
 * getScoreBand(1.0).label  // "Full Success"
 * getScoreBand(0.6).label  // "Assisted Success"
 * getScoreBand(0.0).label  // "Failure"
 * ```
 */
export function getScoreBand(score: number): ScoreBand {
  if (score < 0 || score > 1) {
    throw new RangeError(`Score must be between 0 and 1, got ${score}`);
  }

  // Walk bands in order; return the first band whose range contains the score.
  // Because bands have gaps (e.g. 0.1–0.2), scores in gaps are assigned to
  // the nearest band by checking which band boundary is closer.
  for (const band of SCORE_BANDS) {
    if (score >= band.min && score <= band.max) {
      return band;
    }
  }

  // Score falls in a gap between bands — find the closest band.
  let closest: ScoreBand = SCORE_BANDS[0];
  let minDistance = Infinity;
  for (const band of SCORE_BANDS) {
    const distance = Math.min(
      Math.abs(score - band.min),
      Math.abs(score - band.max),
    );
    if (distance < minDistance) {
      minDistance = distance;
      closest = band;
    }
  }
  return closest;
}

// ────────────────────────────────────────────────────────────────
// Token Usage
// ────────────────────────────────────────────────────────────────

/**
 * Token usage from an LLM API call.
 */
export interface TokenUsage {
  /** Number of input (prompt) tokens */
  inputTokens: number;
  /** Number of output (completion) tokens */
  outputTokens: number;
  /** Total tokens — sum of the billable buckets (input + output + cache read/write when reported) */
  totalTokens: number;
  /**
   * Tokens read from the provider cache. Optional: absent when the judge
   * transport reported no cache counters, so historic `evals.jsonl` rows keep
   * parsing unchanged.
   *
   * @since 1.61.0 HOK-3409
   */
  cacheReadTokens?: number;
  /**
   * Tokens written to the provider cache. Optional, same rules as
   * {@link TokenUsage.cacheReadTokens}.
   *
   * @since 1.61.0 HOK-3409
   */
  cacheWriteTokens?: number;
}

// ────────────────────────────────────────────────────────────────
// Intervention Record
// ────────────────────────────────────────────────────────────────

/**
 * Intervention type enum — describes the reason for human intervention.
 *
 * @since 1.44.0 added unknown_attribution
 */
export type InterventionType =
  | 'clarification'
  | 'bugfix'
  | 'manual_merge'
  | 'environment_fix'
  | 'prompt_edit'
  | 'scope_change'
  | 'recovery'
  | 'rollback'
  | 'unknown_attribution';

/**
 * Intervention severity enum — indicates impact level.
 */
export type InterventionSeverity = 'low' | 'med' | 'high';

/**
 * Stable eligibility error codes for downstream training and budget export.
 *
 * @since 1.14.0
 * @since 1.30.0 added missing_feature_outcome, invalid_feature_outcome, failed_feature_outcome
 * @since 1.39.0 added missing_challenge_stage
 * @since 1.42.0 added eval_fast_failed
 * @since 1.43.0 added provisional_model_identity
 */
export type EligibilityErrorCode =
  | 'missing_routing'
  | 'missing_cost'
  | 'missing_budget'
  | 'missing_budget_snapshot'
  | 'missing_outcome'
  | 'missing_task_descriptor'
  | 'missing_model_identity'
  | 'missing_feature_outcome'
  | 'invalid_feature_outcome'
  | 'failed_feature_outcome'
  | 'missing_challenge_stage'
  | 'eval_fast_failed'
  | 'provisional_model_identity'
  /**
   * HOK-3143: the provider substituted a different concrete model than the
   * one certified for a stage of this run. Attribution would mis-credit the
   * certified identity, so the record is ineligible for training.
   */
  | 'provider_model_substitution';

// ────────────────────────────────────────────────────────────────
// Feature Outcome Diagnostics (HOK-2262)
// ────────────────────────────────────────────────────────────────

/**
 * Machine-readable eligibility classification from the feature outcome artifact.
 *
 * @since 1.30.0
 */
export type FeatureOutcomeEligibilityDiagnostic =
  | 'eligible'
  | 'ineligible_missing_outcome'
  | 'ineligible_failed_outcome'
  | 'unknown';

/**
 * Reason for the current diagnostic state of the feature outcome artifact.
 *
 * @since 1.30.0
 */
export type FeatureOutcomeDiagnosticReason =
  | 'artifact_absent'
  | 'malformed_json'
  | 'invalid_root'
  | 'incomplete_outcome'
  | 'invalid_outcome'
  | 'loaded';

/**
 * Normalized outcome fields extracted from the feature-state artifact.
 * All fields are optional; presence indicates the artifact contained them.
 *
 * @since 1.30.0
 */
export interface FeatureOutcomeNormalizedFields {
  completed?: boolean;
  merged?: boolean | null;
  ciPassed?: boolean | null;
  reviewPassed?: boolean | null;
  readyPassed?: boolean | null;
  manualIntervention?: boolean | null;
  interventionCount?: number | null;
  reverted?: boolean | null;
  evalScore?: number | null;
  costUsd?: number | null;
  durationSeconds?: number | null;
}

/**
 * Structured diagnostics for the feature outcome artifact consumption path.
 *
 * Attached to eval records so eval/export consumers can observe artifact
 * presence, validity, source provenance, normalized fields, missing/invalid
 * field reasons, eligibility classification, and conflicts with reconstructed
 * outcome state — without changing existing reconstruction behavior.
 *
 * @since 1.30.0
 */
export interface FeatureOutcomeDiagnostics {
  /** Whether a feature-state or feature-outcome artifact file was found on disk. */
  present: boolean;
  /** Whether the artifact was parseable and had a valid outcome object. */
  valid: boolean;
  /** Whether the artifact was actually used (valid and all required fields present). */
  used: boolean;
  /** Basename of the resolved artifact file. */
  sourceFile?: string;
  /** SHA-256 hex hash of the raw artifact bytes. */
  sourceHash?: string;
  /** schemaVersion field from the artifact root. */
  schemaVersion?: string;
  /** Reason for the current diagnostic state. */
  reason?: FeatureOutcomeDiagnosticReason;
  /** Normalized outcome fields from the artifact. */
  normalizedFields?: FeatureOutcomeNormalizedFields;
  /** Keys that were absent from the artifact outcome object. */
  missingFields?: string[];
  /** Keys that were present but had unexpected types. */
  invalidFields?: string[];
  /** Machine-readable eligibility classification from the artifact. */
  eligibilityDiagnostic?: FeatureOutcomeEligibilityDiagnostic;
  /** True when at least one field conflicts with the reconstructed outcome. */
  conflictsWithReconstruction?: boolean;
  /** Names of fields that differ between artifact and reconstruction. */
  conflictingFields?: string[];
}

/**
 * `eval_prompt_too_large` is retired (HOK-3493): the eval's own byte limit is
 * gone, and an oversize change is now refused by the judge adapter's typed
 * `context-window-exceeded`. No recorded eval ever carried the old value.
 */
export type EvalFailureReason = 'pr_diff_unavailable';

export type EvalPromptComponentName =
  | 'taskPrompt'
  | 'prReviewOutput'
  | 'interventionMetadata'
  | 'taskPacket'
  | 'planContent'
  | 'selfReviewSummary'
  | 'templateScaffold';

export type EvalOversizePolicy = 'fail' | 'truncate';
export type PromptSizeAction = 'pass' | 'truncated' | 'rejected';

export interface PromptSizeDiagnostic {
  totalBytes: number;
  limitBytes: number;
  perComponentBytes: Record<EvalPromptComponentName, number>;
  policy: EvalOversizePolicy;
  action: PromptSizeAction;
  truncatedComponents?: {
    name: EvalPromptComponentName;
    originalBytes: number;
    finalBytes: number;
    removedBytes: number;
  }[];
}

export const BUDGET_MISSING: EligibilityErrorCode = 'missing_budget';

/**
 * A single structured intervention event.
 *
 * Captures when, why, and how a human intervened during task execution.
 * Enables ML routing to learn which task characteristics lead to babysitting.
 */
export interface InterventionRecord {
  /** ISO 8601 datetime when the intervention occurred */
  timestamp: string;

  /** Type of intervention (reason) */
  type: InterventionType;

  /** Severity/impact of the intervention */
  severity: InterventionSeverity;

  /** Human-readable description of what was done */
  note: string;

  /** Optional time spent on this intervention in seconds */
  timeSpentSeconds?: number;
}

// ────────────────────────────────────────────────────────────────
// Routing Decision (HOK-775)
// ────────────────────────────────────────────────────────────────

/**
 * A single candidate configuration considered during routing.
 *
 * Captures the full specification of a model + agent + toolset combination
 * that was eligible for selection by the router.
 */
export interface RoutingCandidate {
  /** Agent type (e.g., "claude", "codex") */
  agentType: string;

  /** Model identifier (e.g., "claude-opus-4-6", "gpt-5.3-codex") */
  modelId: string;

  /** Specific model version string (optional) */
  modelVersion?: string;

  /** Toolset variant identifier (optional) */
  toolsetId?: string;

  /** Price tier classification (e.g., "low", "medium", "high") */
  priceTier?: string;
}

/**
 * Routing decision metadata capturing all candidates considered.
 *
 * Records the full decision context: which models were eligible,
 * which was chosen, and why. Essential for training routing models
 * to learn cost/quality tradeoffs.
 *
 * **Why this matters:** Without the candidate set, a router can't learn
 * "use cheaper model when similar quality" because it never sees what
 * "similar" meant relative to the alternatives.
 */
export interface RoutingDecision {
  /**
   * All candidate configurations that were eligible for this task.
   *
   * Should include at least 2 candidates (otherwise no decision was made).
   */
  candidates: RoutingCandidate[];

  /**
   * The chosen candidate.
   *
   * Can be either:
   * - A full RoutingCandidate object (reference)
   * - A number (index into the candidates array)
   */
  chosen: RoutingCandidate | number;

  /**
   * Decision policy version that made this choice.
   *
   * Examples: "baseline", "router-v1.0", "router-v2.1-prod"
   */
  decisionPolicyVersion: string;

  /**
   * Optional rationale or top features used for the decision.
   *
   * Can be free text or structured (e.g., JSON of feature weights).
   */
  decisionRationale?: string;

  /** Route strategy used to produce the underlying workflow route. */
  routeMode?: string;

  /** Stable version identifier for route artifact structure. */
  routeArtifactSchemaVersion?: string;

  /** Stable version identifier for policy resolution logic. */
  policyResolverVersion?: string;

  /** Whether quota operating mode constrained the route independent of policy source. */
  operatingModeDependency?: 'normal' | 'constrained' | 'survival';

  /** Runtime-governed resource selections used while making the routing decision. */
  resourceSelections?: RuntimeResourceSelection[];
}

export interface ManifestRef {
  sessionId: string;
  manifestDigest: string;
  path?: string;
}

// ────────────────────────────────────────────────────────────────
// Task Context (HOK-774)
// ────────────────────────────────────────────────────────────────

/**
 * Task type classification for routing and evaluation.
 */
export type TaskType =
  | 'bugfix'
  | 'feature'
  | 'refactor'
  | 'chore'
  | 'docs'
  | 'test'
  | 'infra';

/**
 * Change kind classification for understanding task scope.
 */
export type ChangeKind = 'modify_existing' | 'create_new' | 'mixed';

/**
 * Complexity band classification for task difficulty.
 */
export type ComplexityBand = 'xs' | 's' | 'm' | 'l' | 'xl';

/**
 * Task constraints that affect how the task can be executed.
 */
export interface TaskConstraints {
  /** Whether the task requires strict adherence to a style guide */
  hasStrictStyle?: boolean;

  /** Whether the task has modules/files that must not be touched */
  mustNotTouchX?: boolean;

  /** Whether the task is timeboxed with a deadline */
  timeboxed?: boolean;

  /** Whether the task must be completed without network access */
  noNetAccess?: boolean;
}

/**
 * Task context metadata for routing and evaluation.
 *
 * Describes the nature of the task to enable better model selection,
 * routing decisions, and stratified evaluation.
 */
export interface TaskContext {
  /** Type of task being performed */
  taskType: TaskType;

  /** Whether the task modifies existing code, creates new code, or both */
  changeKind: ChangeKind;

  /** Complexity score (0-1) or band classification */
  complexity: number | ComplexityBand;

  /** Special constraints that apply to this task */
  constraints?: TaskConstraints;

  /** Estimated number of files to be touched */
  filesTouchedEstimate?: number;

  /** Estimated lines of code to be changed */
  expectedLoCChange?: number;

  /** Domain-specific knowledge required (e.g., "payments", "auth", "k8s") */
  requiresDomainKnowledge?: string | boolean;
}

// ────────────────────────────────────────────────────────────────
// Repo Context (HOK-774)
// ────────────────────────────────────────────────────────────────

/**
 * Repository visibility classification.
 */
export type RepoVisibility = 'oss' | 'private';

/**
 * Repository size metrics.
 */
export interface RepoSize {
  /** Total number of files in the repository */
  fileCount: number;

  /** Total lines of code in the repository */
  loc: number;

  /** Number of dependencies (approximate) */
  dependencyCount: number;
}

/**
 * Repository context metadata for routing and evaluation.
 *
 * Describes the repository characteristics to enable better model selection,
 * routing decisions, and stratified evaluation.
 */
export interface RepoContext {
  /** Stable identifier for the repository (hash or slug) */
  repoId: string;

  /** Whether the repository is open source or private */
  repoVisibility: RepoVisibility;

  /** Primary programming language */
  primaryLanguage: string;

  /** Map of language to percentage (e.g., {"TypeScript": 75, "JavaScript": 25}) */
  languages?: Record<string, number>;

  /** Frameworks used in the repository */
  frameworks?: string[];

  /** Build system (e.g., "webpack", "vite", "gradle") */
  buildSystem?: string;

  /** Package manager (e.g., "npm", "yarn", "pnpm") */
  packageManager?: string;

  /** Test frameworks (e.g., ["jest", "vitest"]) */
  testFrameworks?: string[];

  /** CI provider (e.g., "github-actions", "gitlab-ci") */
  ciProvider?: string;

  /** Repository size metrics */
  repoSize?: RepoSize;

  /** Whether the repository is a monorepo */
  monorepo?: boolean;
}

// ────────────────────────────────────────────────────────────────
// Outcome Decomposition (HOK-776)
// ────────────────────────────────────────────────────────────────

/**
 * Status of a single CI check run.
 */
export interface CiCheck {
  /** Check name (e.g. "tests", "lint", "build") */
  name: string;
  /** Check status */
  status: 'success' | 'failure' | 'pending' | 'skipped' | 'cancelled';
  /** Check duration in seconds (if available) */
  durationSeconds?: number;
}

/**
 * CI/CD outcome: whether checks ran and their results.
 */
export interface CiOutcome {
  /** Whether CI checks were triggered for this PR */
  ran: boolean;
  /** Whether all CI checks passed */
  passed: boolean;
  /** Individual check results */
  checks: CiCheck[];
}

/**
 * Test outcome: test additions and results.
 */
export interface TestsOutcome {
  /** Whether new test files were added in this PR */
  added: boolean;
  /** Test pass rate (0-1), if test results are available */
  passRate?: number;
  /** Total test execution time in seconds, if available */
  durationSeconds?: number;
}

/**
 * Provenance for a `build_ok` value: which rung of the collection ladder
 * produced it. See `docs/arbiter/static-features.md` for the full ladder.
 *
 * - `local-build`: ran a configured build command inside the candidate checkout.
 * - `ci-build-check`: read a build-named CI check from `gh pr checks`.
 * - `ci-pipeline`: derived from the conjunction of terminal CI checks when no
 *   single build-named check exists but CI compiles the tree end-to-end.
 */
export type StaticBuildEvidence = 'local-build' | 'ci-build-check' | 'ci-pipeline';

/**
 * Static analysis outcome.
 *
 * Two sets of fields coexist here:
 *
 * 1. **S1 Static group** (`type_errors`, `lint_errors`, `build_ok`,
 *    `complexity_delta`, plus provenance `build_evidence` and
 *    `complexity_metric`). Names and semantics are verbatim from the frozen
 *    `candidate_features/v1` contract (Arbiter S1). Null means the documented
 *    evidence was unavailable; `0` and `false` are observed values, never
 *    defaults. Collected by `shared/lib/static-features.ts` per HOK-2806.
 * 2. **Legacy CI-check-name matches** (`lintDelta`, `typecheckPassed`,
 *    `securityFindingsDelta`). These were empty in 100% of records because
 *    wavemill's CI check names don't match the pattern; retained for
 *    backward compat but distinct from the S1 group above.
 */
export interface StaticAnalysisOutcome {
  // ── S1 Static group (HOK-2806) ──
  /**
   * Type-check errors reported for the candidate. `null` when no supported
   * type checker completed successfully (missing binary, missing config,
   * timeout, spawn failure, unparseable output).
   */
  type_errors?: number | null;
  /**
   * Lint errors reported for the candidate. `null` when no supported linter
   * completed successfully.
   */
  lint_errors?: number | null;
  /**
   * Whether the configured build completed successfully. `null` when no
   * build ran to a terminal result. Per the frozen S1 note: a CI
   * `{ ran: false, passed: true }` conclusion maps to `null`, not `false`.
   */
  build_ok?: boolean | null;
  /**
   * Candidate-minus-base change in the configured code-complexity metric.
   * `null` when the analyzer could not run on both revisions. See the
   * `complexity_metric` provenance field for the metric id.
   */
  complexity_delta?: number | null;
  /** Which rung of the build ladder produced `build_ok`. */
  build_evidence?: StaticBuildEvidence | null;
  /** Metric id used to compute `complexity_delta` (e.g. `wavemill-cyclomatic/v1`). */
  complexity_metric?: string | null;

  // ── Legacy CI-check-name matches ──
  /** Change in lint errors (negative = improvement, positive = regression) */
  lintDelta?: number;
  /** Whether typecheck passed */
  typecheckPassed?: boolean;
  /** Change in security findings (negative = improvement) */
  securityFindingsDelta?: number;
}

/**
 * Review outcome: human review activity on the PR.
 */
export interface ReviewOutcome {
  /** Whether human review was required (any review comments or changes requested) */
  humanReviewRequired: boolean;
  /** Number of distinct review submission rounds */
  rounds: number;
  /** Number of approval reviews */
  approvals: number;
  /** Number of change request reviews */
  changeRequests: number;
  /** Number of self-review iterations (from review-changes tool) */
  selfReviewIterations?: number;
  /** Number of blocker findings in self-review */
  selfReviewBlockers?: number;
  /** Number of warning findings in self-review */
  selfReviewWarnings?: number;
}

/**
 * Rework outcome: agent iterations and failures during implementation.
 */
export interface ReworkOutcome {
  /** Number of agent iterations (session turns, commits, or retries) */
  agentIterations: number;
  /** Number of tool/API call failures, if tracked */
  toolFailures?: number;
}

/**
 * Delivery outcome: PR creation, merge status, and timing.
 */
export interface DeliveryOutcome {
  /** Whether a PR was created */
  prCreated: boolean;
  /** Whether the PR was merged */
  merged: boolean;
  /** Time from PR creation to merge in seconds, if merged */
  timeToMergeSeconds?: number;
}

/**
 * Decomposed outcome components for granular eval analysis.
 *
 * Stores the raw outcome data that contributes to the overall score.
 * This enables re-scoring with different utility functions and
 * routing based on outcome patterns.
 */
export interface Outcomes {
  /** Hard gate: whether the task succeeded (derived from score) */
  success: boolean;
  /** CI/CD check results */
  ci?: CiOutcome;
  /** Test additions and results */
  tests?: TestsOutcome;
  /** Static analysis results */
  staticAnalysis?: StaticAnalysisOutcome;
  /** Human review activity */
  review: ReviewOutcome;
  /** Agent rework and failures */
  rework: ReworkOutcome;
  /** PR delivery status */
  delivery: DeliveryOutcome;
}

/**
 * Budget constraints applied to the task at routing time.
 *
 * Separate from taskContext.constraints, which describes prompt-level rules
 * such as style, scope, or environment restrictions.
 */
export interface EvalConstraints {
  /** Maximum routing budget in USD for the task. */
  maxCostUsd?: number;
  /**
   * Where `maxCostUsd` came from (HOK-3390). `default` means no caller or
   * config set it — downstream treats it as a missing budget.
   *
   * @since 1.59.0
   */
  budgetSource?: BudgetSource;
}

// ────────────────────────────────────────────────────────────────
// Difficulty Classification (HOK-777)
// ────────────────────────────────────────────────────────────────

/**
 * Difficulty band classification for task complexity.
 *
 * Derived from quantifiable signals (LOC touched, files modified, etc.)
 * to enable weighted rewards and stratified evaluation.
 */
export type DifficultyBand = 'trivial' | 'easy' | 'medium' | 'hard' | 'very_hard';

/**
 * Quantifiable difficulty signals computed from PR data.
 *
 * These metrics are derived from git diff analysis and provide
 * objective measures of task complexity.
 */
export interface DifficultySignals {
  /** Lines of code touched (additions + deletions) */
  locTouched: number;

  /** Number of files modified in the PR */
  filesTouched: number;

  /** Dependency depth (optional - 0 if not computed) */
  dependencyDepth?: number;

  /** Test runtime in seconds (optional) */
  testRuntime?: number;

  /** Module hotspot score 0-100 (optional - based on git history) */
  moduleHotspotScore?: number;

  /** True when diff parsing returned suspicious results (e.g. 0 LOC with files present) */
  diffUncertain?: boolean;
}

/**
 * Tech stack and size stratum for stratified evaluation.
 *
 * Format: "{tech_stack}_{size_band}"
 * Examples: "ts_nextjs_small", "py_django_med", "go_std_large"
 */
export type Stratum = string;

// ────────────────────────────────────────────────────────────────
// Per-Stage Outcomes (HOK-1004)
// ────────────────────────────────────────────────────────────────

/**
 * A single structured per-stage rubric criterion from the eval judge.
 *
 * @since 1.11.0
 */
export interface RubricCriterion {
  /** Criterion identifier, e.g. "requirement_coverage" */
  criterion: string;
  /** Normalized score 0.0-1.0 for this stage criterion */
  score: number;
  /** Optional brief explanation from the judge */
  notes?: string;
}

/**
 * Per-stage quality attribution from the eval judge.
 *
 * Captures how well a specific workflow stage performed,
 * enabling GEPA to attribute quality loss to specific prompt artifacts.
 */
export interface StageScore {
  /** Quality score 0.0–1.0 for this stage */
  score: number;
  /** 1-2 sentence attribution rationale */
  rationale: string;
  /** Detailed plan critique when available for the plan stage */
  planCritique?: PlanCritique;
  /** Structured criterion-level scores for this stage */
  rubricCriteria?: RubricCriterion[];
}

/**
 * A single plan-critique rubric dimension.
 *
 * Captures both the normalized score and the judge's rationale so plan
 * quality can be compared directly across models.
 */
export interface PlanCritiqueDimension {
  /** Quality score 0.0–1.0 for this planning dimension */
  score: number;
  /** 1-2 sentence rationale for the score */
  rationale: string;
}

/**
 * Explicit critique of plan quality across the key planning dimensions.
 */
export interface PlanCritique {
  /** Whether the plan chose the right component/service boundaries */
  component_boundaries: PlanCritiqueDimension;
  /** Whether the plan surfaced key invariants and constraints */
  invariant_coverage: PlanCritiqueDimension;
  /** Whether the proposed approach was viable and correct */
  approach_soundness: PlanCritiqueDimension;
  /** Whether implementation had to patch around plan gaps */
  missed_patches: PlanCritiqueDimension;
  /** Aggregate plan-quality assessment */
  overall: PlanCritiqueDimension;
}

export type ChallengeEvalStage = 'plan' | 'review';

export type EvalRecordChallengeStage = ChallengeStage | 'unrecoverable';

export type ChallengeStageEvalProvenance = 'direct' | 'inferred';

export interface ChallengeStageEvidenceItem {
  /** Stable label for the evidence item. */
  label: string;
  /** Compact summary suitable for prompts and dashboards. */
  summary: string;
  /** Optional source artifact identifier. */
  source?: string;
}

export interface ChallengeStageEval {
  /** Workflow stage being evaluated directly. */
  stage: ChallengeEvalStage;
  /** Whether the evidence was captured directly or inferred from proxies. */
  provenance: ChallengeStageEvalProvenance;
  /** Short operator-facing summary of the stage evidence status. */
  summary: string;
  /** Why the collector fell back to inferred evidence, when applicable. */
  fallbackReason?: string;
  /** Normalized evidence items for comparison prompts. */
  evidence: ChallengeStageEvidenceItem[];
}

/**
 * Which scoring boundary was the binding constraint on the final score.
 *
 * Identifies the rule from "Scoring boundaries (strict)" that capped the
 * final score, enabling analysis of which boundary applies most often.
 *
 * @since 1.10.0
 */
export type RubricDeterminativeBoundary =
  | 'no_interventions'
  | 'cosmetic_only'
  | 'functional_bug'
  | 'multiple_bugs'
  | 'heavy_intervention'
  | 'unverified_prediction'
  | 'vacuous_safety_gate';

/**
 * Score and rationale for a single rubric criterion.
 *
 * @since 1.10.0
 */
export interface RubricCriterionScore {
  /** Normalized score 0.0–1.0 for this criterion */
  score: number;
  /** 1-sentence rationale from the judge */
  rationale: string;
}

/**
 * Per-criterion rubric scores from the eval judge.
 *
 * @since 1.10.0
 */
export interface RubricCriteria {
  /** Were all requirements in the task prompt addressed? */
  completeness: RubricCriterionScore;
  /** Does the implementation work correctly? */
  correctness: RubricCriterionScore;
  /** Clean, idiomatic, follows project conventions? */
  code_quality: RubricCriterionScore;
  /** Combined count + severity penalty (1.0 = no interventions, 0.0 = maximum) */
  intervention_impact: RubricCriterionScore;
  /** Holistic judgment of autonomous execution (1.0 = fully autonomous) */
  autonomy: RubricCriterionScore;
}

/**
 * Structured rubric criteria evaluation from the judge.
 *
 * Captures per-criterion scores as durable training signal and records
 * which scoring boundary was the binding constraint on the final score.
 * Rubric version 1.1 added the `unverified_prediction` and
 * `vacuous_safety_gate` boundary names while keeping the field optional.
 *
 * @since 1.10.0
 */
export interface RubricEval {
  /** Schema version for this rubricEval shape (currently "1.0") */
  schema_version: '1.0';
  /** Semantic rubric version; bump when criteria/boundaries change meaningfully */
  rubric_version: string;
  /** Per-criterion scores */
  criteria: RubricCriteria;
  /** Which scoring boundary was the binding constraint on the final score */
  determinative_boundary?: RubricDeterminativeBoundary;
}

/**
 * Provenance of rubric metadata attached to an eval record.
 *
 * Distinguishes new records with judge-emitted rubric from historical rows
 * that were explicitly marked during backfill, allowing mixed-quality
 * training datasets to weight or filter records safely.
 *
 * @since 1.12.0
 */
export type RubricProvenance = 'judge' | 'backfill_derived' | 'legacy_absent';

/**
 * Routing outcome — deterministic record, not judge-scored.
 *
 * Records the routing decision and its realized outcome for offline
 * routing model training. The judge cannot assess counterfactual model
 * choices, so this is captured deterministically.
 */
export interface RoutingOutcome {
  /** Whether a routing decision was made (vs default model) */
  routingUsed: boolean;
  /** Number of candidates considered */
  candidateCount: number;
  /** Model that was chosen */
  chosenModel?: string;
  /** Score achieved by the workflow */
  scoreAchieved?: number;
  /** Workflow cost in USD */
  costUsd?: number;
  /** Policy version that made the decision */
  policyVersion?: string;
}

/**
 * Per-stage outcome attribution for GEPA training.
 *
 * Each stage gets a quality score that helps identify where in the
 * pipeline quality was lost. For example, if the overall score is 0.7,
 * the stage scores should clarify whether the spec was the problem
 * (low expansion, higher implementation) or the code was the problem
 * (high expansion, low implementation).
 */
export interface StageOutcomes {
  /** Task packet / expansion quality */
  expansion?: StageScore;
  /** Plan quality and adherence */
  plan?: StageScore;
  /** Implementation quality (given spec + plan) */
  implementation?: StageScore;
  /** Self-review effectiveness */
  review?: StageScore;
  /** Routing decision record (deterministic) */
  routing?: RoutingOutcome;
}

// ────────────────────────────────────────────────────────────────
// Task Descriptor (HOK-1120)
// ────────────────────────────────────────────────────────────────

/**
 * Heuristic signals derived from task prompt and PR diff.
 *
 * These are objective, deterministic features that can be computed
 * without LLM calls or domain expertise. All features are privacy-safe
 * (no repo names, issue IDs, or code snippets).
 */
export interface HeuristicSignals {
  /** Type of task being performed */
  task_type: TaskType;
  /** Programming languages used (from file extensions) */
  languages: string[];
  /** Frameworks detected in the codebase */
  framework_tags: string[];
  /** Number of files modified in the PR */
  files_touched: number;
  /** Repository size in lines of code */
  repo_size_loc: number;
  /** Approximate token count of task description */
  description_tokens: number;
  /** Whether the task creates new code (vs modifying existing) */
  is_greenfield: boolean;
  /** Whether the task involves a database migration */
  has_migration: boolean;
  /** Whether the task has UI components */
  has_ui: boolean;
  /** Whether the task adds or modifies tests */
  has_tests: boolean;
  /** Whether the task spans multiple services */
  cross_service: boolean;
}

/**
 * Learned signals that require classification or embedding.
 *
 * These features may be derived from LLM classifiers, embeddings,
 * or trained models. They capture higher-level semantics beyond
 * what heuristics can detect.
 */
export interface LearnedSignals {
  /** Complexity score 1-5 (mapped from xs/s/m/l/xl bands) */
  complexity: number;
  /** Domain classification for the task */
  domain: string;
  /** Risk flags detected in the task */
  risk_flags: string[];
  /** Optional vector store reference for nearest-neighbor lookup */
  embedding_id?: string;
}

/**
 * Constraints and objectives for task execution.
 *
 * Captures resource limits and optimization goals that guide
 * routing decisions.
 */
export interface DescriptorConstraints {
  /** Maximum cost budget in USD */
  max_cost_usd?: number;
  /** Provenance of `max_cost_usd` (HOK-3390, @since 1.59.0) */
  budget_source?: BudgetSource;
  /** Maximum time budget in minutes */
  max_time_minutes?: number;
  /** Models available for routing consideration */
  models_available: string[];
  /** Routing objective (maximize success, minimize cost, or balanced) */
  objective: 'max_success' | 'min_cost' | 'balanced';
  /** Optional capability-aware routing constraints */
  capability_constraints?: {
    minContextWindow?: number;
    requiresTools?: boolean;
    requiresMultimodal?: boolean;
    maxLatencyTier?: 'fast' | 'standard' | 'slow';
  };
}

/**
 * Per-stage execution details for a workflow stage.
 *
 * Records which model was used and the resulting quality, cost, and time.
 * Used for offline routing model training.
 */
export interface StageDescriptor {
  /** Model identifier used for this stage */
  model: string;
  /** Quality score 0-1 for this stage (null pre-eval) */
  score?: number;
  /** Cost in USD for this stage */
  cost_usd?: number;
  /** Time spent on this stage in minutes */
  time_minutes?: number;
}

/**
 * Overall task outcome summary.
 *
 * Aggregates quality, cost, time, and intervention metrics for the
 * complete workflow. Used as training labels for routing models.
 */
export interface DescriptorOutcome {
  /** Overall quality score 0-1 */
  overall_score: number;
  /** Total workflow cost in USD */
  total_cost_usd?: number;
  /** Total workflow time in minutes */
  total_time_minutes?: number;
  /** Number of human interventions required */
  interventions: number;
  /** Types of interventions that occurred */
  intervention_types: string[];
}

/**
 * Task descriptor for router training and prediction.
 *
 * Consolidates all generalizable task features into a single,
 * privacy-safe, router-friendly structure. Contains no repo names,
 * issue IDs, or proprietary code snippets.
 *
 * This descriptor serves dual purposes:
 * 1. Router input (pre-eval): signals + constraints → predict model assignment
 * 2. Training label (post-eval): signals + stages + outcome → learn routing policy
 *
 * @since 1.4.0
 */
export interface TaskDescriptor {
  /** Schema version for forward compatibility */
  schema_version: '1.0';
  /** Heuristic and learned feature signals */
  signals: {
    heuristic: HeuristicSignals;
    learned: LearnedSignals;
  };
  /** Constraints and routing objectives */
  constraints: DescriptorConstraints;
  /** Per-stage model assignments and outcomes */
  stages: Record<string, StageDescriptor>;
  /** Rubric-derived features for router training */
  rubric?: {
    /** Whether rubric criteria were present on this record */
    has_rubric: boolean;
    /** Number of criteria with valid finite scores */
    criterion_count: number;
    /** Mean score across valid criteria */
    mean_score: number;
    /** Per-criterion scores (fixed bounded dimensions) */
    criteria_scores: {
      completeness: number;
      correctness: number;
      code_quality: number;
      intervention_impact: number;
      autonomy: number;
    };
    /** Which rubric boundary determinatively capped the score */
    determinative_boundary?: string;
  };
  /** Overall outcome (null when used as router input pre-eval) */
  outcome?: DescriptorOutcome;
}

// ────────────────────────────────────────────────────────────────
// Fallback Event (HOK-1336)
// ────────────────────────────────────────────────────────────────

/**
 * Outcome taxonomy for cross-model fallback events.
 */
export type FallbackOutcome = 'success' | 'all_exhausted' | 'non_quota_error';

/**
 * Snapshot of a single model's quota health at fallback time.
 */
export interface QuotaSnapshotEntry {
  /** Current quota status for the model. */
  status: 'healthy' | 'degrading' | 'exhausted';
  /** When the model's quota is expected to recover, if known. */
  resetAt: string | null;
  /** Estimated remaining capacity, if available. */
  remainingEstimate: number | null;
  /** Confidence in the current estimate, normalized to 0-1. */
  confidence: number;
}

/**
 * Structured metadata for a quota-driven fallback event.
 *
 * Uses snake_case to match downstream training consumers.
 *
 * @since 1.6.0
 */
export interface FallbackEventMetadata {
  /** Schema version for forward compatibility. */
  schema_version: '1.0';
  /** Model preferred before any fallback occurred. */
  preferred_model: string;
  /** Model that ultimately produced the response, or null if none succeeded. */
  fallback_model: string | null;
  /** Task type used to select the fallback ladder. */
  task_type: RegistryTaskType | null;
  /** Difficulty classification supplied by the caller when known. */
  difficulty?: DifficultyBand | null;
  /** Quota-state snapshot captured near the fallback event. */
  quota_snapshot: {
    snapshotAt: string;
    models: Record<string, QuotaSnapshotEntry>;
  };
  /** Whether a human manually intervened in the fallback path. */
  human_intervention: boolean;
  /** Final outcome of the fallback sequence. */
  outcome: FallbackOutcome;
  /** End-to-end wall-clock duration across the fallback sequence. */
  latency_ms: number;
  /** Observed cost in USD across the fallback sequence, if surfaced. */
  cost_usd: number | null;
  /** Ordered list of models that failed before success or terminal exit. */
  fallback_chain: Array<{ model: string; reason: string }>;
}

// ────────────────────────────────────────────────────────────────
// Wavemill Router Eval (HOK-1507)
// ────────────────────────────────────────────────────────────────

export type WavemillRouterMeasurementPolicy =
  | 'replay_exact_match'
  | 'challenge_prospective'
  | 'subagent_model_economics_shadow';

export interface WavemillRouterDiagnostics {
  scoreable_coverage: number;
  invalid_route_rate: number;
  budget_compliance_rate: number;
  completion_success_rate: number;
  total_cost_usd: number;
  timing_p50_ms: number;
  timing_p95_ms: number;
  intervention_rate: number;
  intervention_count: number;
  total_records: number;
  scoreable_records: number;
  invalid_route_records: number;
  prediction_coverage?: number;
  mean_cost_error_usd?: number;
  mean_absolute_cost_error_usd?: number;
  mean_success_delta?: number;
  success_brier_score?: number;
}

export interface WavemillRouterScoringMetadata {
  scorer_id: string;
  measurement_policy: WavemillRouterMeasurementPolicy;
}

export interface EvalChallengeRouteContext {
  decisionSource: 'bootstrap' | 'expanded' | 'preserved';
  bootstrapRoute?: EvalRouteArtifact;
  expandedRoute?: EvalRouteArtifact;
  refreshRationale?: string;
}

export interface EvalRouteArtifact {
  coder: string;
  codeDepth: string;
  reviewer: string;
  reviewMode: string;
  harnessId?: string;
  planner?: string;
  planDepth?: string;
  artifactPath?: string;
  artifactHash?: string;
  inputHash?: string;
  source?: string;
  cacheHit?: boolean;
  routeSource?: 'batch' | 'single' | 'cache';
  routerMode?: 'normal' | 'constrained' | 'survival';
  routingMode?: string;
  expectedMetrics?: Record<string, unknown>;
}

export interface EvalRouteProvenance {
  bootstrapRoute?: EvalRouteArtifact;
  expandedRoute?: EvalRouteArtifact;
  activeRoute?: EvalRouteArtifact;
  decisionSource?: 'bootstrap' | 'expanded' | 'preserved';
  /**
   * The one per-stage route record (HOK-3363): what Hokusai recommended, what
   * executed, and every override (escalation, launchability, challenge,
   * operator). Replaces the retired `routeChanged` flag.
   */
  stageRoutes?: StageRoutes;
  /** Hokusai's join key (`inference_log_id`) for the routed decision. */
  hokusaiInferenceLogId?: string;
  expandedCacheHit?: boolean;
  packetHash?: string;
  routeSource?: 'batch' | 'single' | 'cache';
  routerMode?: 'normal' | 'constrained' | 'survival';
  routingMode?: string;
  artifactPath?: string;
  artifactHash?: string;
}

export interface RoutePrediction {
  expectedSuccess?: number;
  expectedCostUsd?: number;
  confidence?: number;
  riskScore?: number;
  taskType?: string;
  taskDifficulty?: string;
  topFeatures?: string[];
  rationaleSummary?: string;
}

export interface RouteCalibration {
  costErrorUsd?: number;
  successDelta?: number;
  predictedSuccess?: number;
  actualSuccess?: boolean;
  predictedCostUsd?: number;
  actualCostUsd?: number;
  interventionCount?: number;
  durationMs?: number;
}

export type SubagentModelEconomicsGate = 'proceed' | 'collect_more_data' | 'stop';
export type SubagentModelEconomicsEvidenceKind = 'observational' | 'paired_replay';

export interface EvalSubagentModelEconomicsPolicyReport {
  schemaVersion: string;
  policy: 'subagent_model_economics_shadow';
  generatedAt?: string;
  summary?: Record<string, unknown>;
  workflows?: Array<Record<string, unknown>>;
  evidenceKind?: SubagentModelEconomicsEvidenceKind;
  recommendation?: {
    gate: SubagentModelEconomicsGate;
    reasons: string[];
  };
}

// ────────────────────────────────────────────────────────────────
// Stage Execution Identity (HOK-3143)
// ────────────────────────────────────────────────────────────────

/**
 * Per-stage provider-identity attribution, derived from the matching
 * stage result's `executionEvidence` block. Lets the eval record expose
 * what the provider actually served vs. what the launcher requested, so
 * attribution and challenge comparison can detect alias retargets and
 * silent model substitutions.
 *
 * @since 1.52.0
 */
export interface StageExecutionIdentity {
  /** Model requested by routing/launch for this stage. */
  intendedModel: string | null;
  /**
   * Model proven to have served the stage. For alias runs this is the
   * concrete target the provider reported. `null` when direct provider
   * evidence was not captured (scripted/test transports).
   */
  executedModel: string | null;
  executionEvidence?: {
    status: 'direct' | 'missing' | 'contradicted' | 'inherited';
    source?: string;
    providerReportedModel?: string;
    requestedWireId?: string;
    certifiedTarget?: string;
    identityVerdict?: 'match' | 'alias-resolved' | 'mismatch' | 'unverifiable' | 'absent';
    /**
     * Installed Pi runtime versions that ran the stage (HOK-3164, @since 1.53.0). Separates
     * pre/post Pi-upgrade native runs, whose token and cost profiles differ.
     */
    piRuntimeVersions?: { 'pi-agent-core'?: string; 'pi-ai'?: string };
  };
}

/**
 * SDK `task_attempt/v1` refs for the stages a task ran, keyed by stage
 * (HOK-3476). Each ref is whatever `attempt-identity.ts` minted at that
 * stage's launch; a missing key means that stage's lineage is unknown, never
 * a fabricated relation.
 */
export interface EvalAttemptLineage {
  planning?: TaskAttemptRef;
  coding?: TaskAttemptRef;
  review?: TaskAttemptRef;
}

// ────────────────────────────────────────────────────────────────
// Eval Record
// ────────────────────────────────────────────────────────────────

/**
 * A single eval result record.
 *
 * Captures everything needed to assess, compare, and analyse an
 * autonomous task execution — the prompt, the model, the outcome
 * score, timing, and any human interventions that occurred.
 */
export interface EvalRecord {
  /** Unique identifier for this eval record (UUID v4 recommended) */
  id: string;

  /** Schema version for forward compatibility (semver, e.g. "1.0.0") */
  schemaVersion: string;

  /** The task prompt that was given to the agent */
  originalPrompt: string;

  /** Model identifier (e.g. "claude-opus-4-6") */
  modelId: string;

  /** Specific model version string for reproducibility */
  modelVersion: string;

  /**
   * HOK-2234: attempted model before fallback resolution.
   *
   * Preserves the model the workflow tried to launch before any runtime
   * fallback changed `modelId`, so audits can distinguish "attempted but fell
   * back" from "never attempted".
   */
  attempted_model?: string;

  /**
   * HOK-2234: Wavemill alias for the attempted model before fallback.
   *
   * Lets coverage audits group attempted launches by the catalog alias even
   * when downstream execution resolved to a different model identifier.
   */
  model_alias?: string;

  /** Model ID used by the LLM judge for this eval */
  judgeModel?: string;

  /** Provider used by the LLM judge for this eval (e.g. "anthropic") */
  judgeProvider?: string;

  /** Execution provider for the evaluated workflow (e.g. "deepseek") */
  provider?: string;

  /** API endpoint used by the evaluated workflow when provider-specific */
  endpoint?: string;

  /** Numeric score between 0 and 1 (inclusive) */
  score: number;

  /** The rubric band label derived from the score */
  scoreBand: ScoreBandLabel;

  /** Wall-clock time in seconds for task completion, or null when unknown */
  timeSeconds: number | null;

  /**
   * Per-phase LLM wall-clock durations in seconds.
   * Computed from stage result file startedAt/finishedAt.
   * Missing phases (skipped or failed) are undefined, not 0.
   */
  phaseDurationsSeconds?: EvalPhaseDurations;

  /** ISO 8601 datetime string when the eval was recorded */
  timestamp: string;

  /** Whether any human intervention was required during the task */
  interventionRequired: boolean;

  /** Number of distinct human interventions during the task */
  interventionCount: number;

  /** Brief description of each human intervention (legacy - prefer interventions field) */
  interventionDetails: string[];

  /** Structured intervention events (machine-usable) */
  interventions?: InterventionRecord[];

  /** Free-text rationale from the LLM judge explaining the score */
  rationale: string;

  /** Linear issue identifier (e.g. "HOK-697"), if the task was issue-based */
  issueId?: string;

  /** Shared identifier linking both sides of a challenge-mode pair */
  challengePairId?: string;

  /** Side within a challenge pair, used to bind intent to evidence. */
  challengeSide?: 'primary' | 'challenger';

  /**
   * Which workflow stage the challenge pair varied (plan | implementation |
   * review), or `unrecoverable` when historical backfill could not establish
   * a stage from evidence. Written at pair creation from the challenge
   * execution intent for new records.
   *
   * @since 1.39.0
   */
  challengeStage?: EvalRecordChallengeStage;

  /** Pull request URL, if the task produced a PR */
  prUrl?: string;

  /**
   * Immutable PR head SHA that was evaluated when this row was produced.
   * This is intentionally distinct from a PR's head when a reader happens to
   * inspect it later; challenge evidence must match this value exactly.
   */
  evaluatedPrHeadSha?: string;

  /** Token usage from the LLM judge API call */
  tokenUsage?: TokenUsage;

  /** Estimated cost in USD based on the pricing table */
  estimatedCost?: number;

  /** Agent that produced the work being evaluated (e.g. "claude", "codex") */
  agentType?: string;

  /** Total estimated cost in USD to build the feature (all agent sessions on this branch) */
  workflowCost?: number;

  /** Native workflow-cost attribution and coverage metadata. */
  workflowCostAttribution?: WorkflowCostAttribution;
  /** Owned native turn evidence; upstream host observations are distinct from launch intent. */
  nativeProviderExecutions?: import('./workflow-cost.ts').NativeProviderExecution[];

  /**
   * Normalized external-harness execution-economics records, one entry per
   * harness (Claude Code, Codex) that produced sessions for this workflow.
   * Local-only diagnostic/economics evidence; not projected to Hokusai
   * submissions. Readers must tolerate absence.
   *
   * @since 1.47.0
   */
  executionEconomics?: EvalExecutionEconomics[];

  /**
   * SDK task-cost summaries (`@hokusai/core` `TaskCostSummaryV1`), one per
   * harness that produced sessions (HOK-3075). Raw evidence behind
   * `workflowCost*`, which is the projection of the primary summary (the SDK
   * is the only cost engine since HOK-3077). Absent when no session produced
   * a cost event, on records written before the bridge, and on records whose
   * collection failed. Local-only; not projected to Hokusai submissions.
   * Readers must tolerate absence.
   *
   * @since 1.54.0
   */
  taskCostSummary?: EvalTaskCostSummary[] | null;

  /**
   * `@hokusai/costs` per-harness totals behind `workflowCost`; `null` marks a
   * harness with an unresolved event.
   *
   * @since 1.56.0
   */
  workflowCostByHarness?: Record<string, number | null>;

  /**
   * `@hokusai/costs` totals per session-ownership kind (`planning`, `coding`,
   * `review`, `ready-remediation`, `helper:<purpose>`, …), each the SDK report
   * over that kind's owned sessions.
   *
   * @since 1.56.0
   */
  workflowCostByKind?: Record<string, number | null>;

  /**
   * Set on a historical record whose `workflowCost` came from the retired
   * native-first harness selection and could not be recomputed from stored
   * per-harness summaries. The value is kept; readers should not aggregate it.
   *
   * @since 1.56.0
   */
  workflowCostUnreliable?: { reason: string; markedAt: string };

  /**
   * HOK-3143: per-stage provider-identity attribution assembled from stage
   * results. When a stage's provider-reported model differed from the
   * certified identity (`identityVerdict === 'mismatch'`), the record is
   * flagged with `provider_model_substitution` and ineligible for training.
   *
   * @since 1.52.0
   */
  stageExecution?: Partial<Record<'planning' | 'coding' | 'review', StageExecutionIdentity>>;

  /**
   * HOK-3362: every native stage attempt that stopped on a budget reason,
   * with the typed fact and its derived fault class, so Hokusai sees an
   * honest outcome instead of a provider or protocol error.
   *
   * @since 1.57.0
   */
  budgetExhaustions?: EvalBudgetExhaustion[];

  /** Whether the record includes the fields required for training export. */
  trainingEligible?: boolean;

  /** Whether the record includes the fields required for budget-eval export. */
  budgetEvalEligible?: boolean;

  /** Primary budget-eval eligibility error when budget metadata is absent. */
  budgetEvalEligibilityError?: EligibilityErrorCode;

  /** Stable machine-readable reasons why the record is ineligible for exports. */
  eligibilityErrors?: EligibilityErrorCode[];

  /** Stable user-readable reason why the record is not reward eligible. */
  nonRewardReason?: {
    code: string;
    message: string;
  };

  /** Provenance for records quarantined during corpus hygiene migration. */
  quarantine_reason?: string;

  /**
   * Provenance for a record re-attested by an explicit recovery tool
   * (HOK-3321). The corrected record is appended to evals.jsonl; the original
   * invalid row is never rewritten or deleted.
   *
   * @since 1.55.0
   */
  correctionProvenance?: {
    supersedes: {
      /** id of the original invalid record this row corrects. */
      evalId: string;
      /** Stable reason code, e.g. `hok-3321-registry-equivalence`. */
      reason: string;
      correctedAt?: string;
      correctedBy?: string;
    };
  };

  /** Stable machine-readable eval failure reason for fast-fail records. */
  failureReason?: EvalFailureReason;

  /**
   * Shadow-mode task packet readiness prediction captured before dispatch.
   * Optional and nullable so scorer failures never invalidate eval records.
   *
   * @since 1.49.0
   */
  task_scorer_result?: EvalTaskScorerResult | null;

  /** Byte-size diagnostic for the eval prompt submitted or rejected. */
  promptSizeDiagnostic?: PromptSizeDiagnostic;

  /** Per-model token usage breakdown from the workflow sessions */
  workflowTokenUsage?: Record<
    string,
    {
      inputTokens: number;
      cacheCreationTokens: number;
      cacheReadTokens: number;
      outputTokens: number;
      costUsd: number;
    }
  >;

  /**
   * Status of workflow cost computation (HOK-883). `unreliable` marks a
   * historical record whose cost absorbed other tasks' native sessions and
   * could not be recomputed (HOK-3256); its cost fields are removed.
   */
  workflowCostStatus?: 'success' | 'no_sessions' | 'no_branch' | 'adapter_error' | 'missing_worktree' | 'skipped' | 'unreliable';

  /** Diagnostic details when workflowCost is missing (HOK-883) */
  workflowCostDiagnostics?: {
    reason: string;
    worktreePath?: string;
    branchName?: string;
    agentType?: string;
    sessionFilesFound?: number;
    matchingTurns?: number;
    totalAssistantTurns?: number;
    branchMismatches?: number;
  };

  /** Missing metadata inputs detected during shared training enrichment. */
  enrichmentDiagnostics?: string[];

  /** Snapshot of the pricing table used for workflowCost calculation (HOK-858) */
  pricingSnapshot?: Record<string, ModelPricing>;

  /** Observation-time model identity snapshot for executed and candidate model references. */
  modelIdentityAttribution?: ModelIdentityAttribution;

  /** Promotion-time normalized cost computed from final explicit pricing without mutating observed cost. */
  normalizedEvaluationCost?: {
    costUsd: number | null;
    basis: 'explicit_pricing' | 'incomplete';
    coverage: 'complete' | 'missing_cache_usage' | 'missing_cache_pricing';
    pricingRevision?: string;
    computedAt: string;
  };

  /** Difficulty band classification (e.g. "easy", "medium", "hard") */
  difficultyBand?: DifficultyBand;

  /** Quantifiable difficulty metrics from PR analysis */
  difficultySignals?: DifficultySignals;

  /** Tech stack and size stratum (e.g. "ts_nextjs_small", "py_django_med") */
  stratum?: Stratum;

  /** Task context metadata for routing and evaluation (HOK-774) */
  taskContext?: TaskContext;

  /** Repository context metadata for routing and evaluation (HOK-774) */
  repoContext?: RepoContext;

  /** Decomposed outcome components (quality, cost, speed, risk dimensions) */
  outcomes?: Outcomes;

  /** Routing decision metadata (required if training routing models) */
  routingDecision?: RoutingDecision;
  /** Resolved-model routing decisions for planner/coder/reviewer launches. */
  routing?: EvalRouting;

  /**
   * Prompt artifacts used during workflow execution.
   *
   * Tracks which prompt template versions were used to enable attribution
   * of performance to specific prompt artifacts. Essential for GEPA
   * (Gradient-based Executable Prompt Adaptation) training.
   *
   * Each artifact captures:
   * - Template name (e.g., "issue-writer", "eval-judge")
   * - Template hash (SHA-256 of template file at time of use)
   * - Filled prompt hash (SHA-256 of filled prompt sent to LLM)
   *
   * @since 1.2.0
   */
  promptArtifacts?: {
    templateName: string;
    templateHash: string;
    filledPromptHash: string;
  }[];

  /** Runtime-governed resource variants used by this run. */
  resourceSelections?: RuntimeResourceSelection[];

  /** Stable harness content hash for the behavior-relevant manifest resources. */
  harnessId?: string;

  manifestRef?: ManifestRef;

  /**
   * Per-stage quality attribution for GEPA training.
   *
   * Captures quality scores for each workflow stage (expansion, plan,
   * implementation, review) to enable attribution of performance to
   * specific prompt artifacts. This tells GEPA which prompt failed when
   * a workflow scores poorly.
   *
   * @since 1.3.0
   */
  stageOutcomes?: StageOutcomes;

  /**
   * Task descriptor for router training.
   *
   * Consolidates generalizable task features (heuristic signals, learned
   * signals, constraints, per-stage outcomes) into a single privacy-safe
   * structure suitable for training routing models. Contains no repo names,
   * issue IDs, or proprietary code snippets.
   *
   * @since 1.4.0
   */
  taskDescriptor?: TaskDescriptor;

  /**
   * Structured rubric criteria evaluation from the judge.
   *
   * Captures per-criterion scores (completeness, correctness, code quality,
   * intervention impact, autonomy) as durable training signal.
   * Also records which scoring boundary was the binding constraint.
   *
   * @since 1.10.0
   */
  rubricEval?: RubricEval;

  /**
   * Provenance of the rubric metadata attached to this eval record.
   *
   * `judge` means the rubric was emitted directly by the eval judge.
   * `backfill_derived` means a later tool reconstructed rubric semantics.
   * `legacy_absent` means the record predates rubric capture and was
   * explicitly marked as lacking rubric data.
   *
   * @since 1.12.0
   */
  rubric_provenance?: RubricProvenance;

  /**
   * Challenge-mode routing context for eval training.
   *
   * Records which route source determined challenge participants and what
   * bootstrap and expanded artifacts were available at decision time.
   *
   * @since 1.16.0
   */
  challengeRouteContext?: EvalChallengeRouteContext;

  /** Selected challenge execution contract for both sides of the pair. */
  challengeIntent?: ChallengeExecutionIntentProjection;

  /** Effective per-stage execution route after expanded routing/contract application. */
  challengeExecutionRoute?: ChallengeRoutingMeta;

  /** Per-stage launch evidence used to attest the challenge contract. */
  challengeExecutionEvidence?: ChallengeExecutionAttestation;

  /** Stable reason when selected challenge intent did not execute. */
  challengeDivergenceReason?: InvalidChallengeReason;

  /** True when this eval record must not count as challenge/training evidence. */
  invalidChallenge?: boolean;

  /** Final delivery decision, independent from causal stage attribution. */
  deliveryVerdict?: DeliveryVerdict;

  /** Causal validity and outcome for the varied challenge stage. */
  stageAttribution?: StageAttribution;

  /** Immutable fork/input identity proving matched pre-stage inputs. */
  forkIdentity?: ForkIdentity;

  /** Executed review identities split by orchestration, analysis and remediation. */
  reviewExecutedIdentity?: ReviewExecutedIdentitySet;

  /**
   * SDK `task_attempt/v1` run/stage-attempt refs carried from each stage's
   * minted lineage (`attempt-identity.ts`, HOK-3476). Per-stage refs are
   * absent, never fabricated, when that stage's launch predates this field
   * or ran through a path not yet migrated.
   *
   * @since 1.62.0
   */
  attemptLineage?: EvalAttemptLineage;

  /**
   * General routing provenance for operator and eval attribution.
   *
   * Captures the bootstrap route that launched planning, any expanded route
   * produced from the task packet, and the active execution route that coding
   * actually used.
   *
   * @since 1.18.0
   */
  routeProvenance?: EvalRouteProvenance;

  /**
   * Authoritative planning execution provenance from `.planning-result.json`.
   *
   * Distinguishes the planner agent/model that actually executed planning from
   * later expanded-route recommendations that may suggest a different planner.
   *
   * @since 1.25.0
   */
  executedPlanning?: EvalExecutedPlanning;

  /**
   * Structured native planning execution outcome from `.planning-result.json`.
   *
   * Captures terminal reason, configured bounds, observed usage, final artifact
   * validity, approval readiness, and prompt provenance for diagnostic eval
   * analysis. This local-only field is not projected to Hokusai submissions.
   *
   * @since 1.35.0
   */
  planningExecutionOutcome?: PlanningExecutionOutcome;

  /**
   * CI-derived pre-PR verification telemetry for first-green analysis.
   *
   * Stores bounded command outcomes, content fingerprints, first remote CI
   * verdict, remediation, overrides, and lifecycle timestamps without raw logs.
   *
   * @since 1.36.0
   */
  verificationTelemetry?: VerificationTelemetry;

  /**
   * First-class planner/reviewer stage evidence for challenge evals.
   *
   * Lets comparisons cite direct phase artifacts when they exist, while still
   * preserving an explicit inferred fallback when direct artifacts are absent.
   *
   * @since 1.31.0
   */
  challengeStageEval?: ChallengeStageEval;

  /** Compact, falsifiable router prediction metadata for this route decision. */
  routePrediction?: RoutePrediction;

  /** Comparison of router predictions against actual workflow outcomes. */
  routeCalibration?: RouteCalibration;

  /**
   * Cross-model fallback telemetry for quota-aware training attribution.
   *
   * @since 1.6.0
   */
  fallbackEvent?: FallbackEventMetadata;

  /**
   * Whether the routing decision violated cost budget constraints.
   *
   * True when the router could not find a model combination within the
   * configured or operating-mode budget, indicating runaway spend risk.
   *
   * @since 1.7.0
   */
  budgetViolated?: boolean;

  /**
   * Structured budget violation details if budgetViolated is true.
   *
   * Captures the cost overage, operating mode, attempted downgrade, and
   * cheapest available option for analysis of budget constraint tuning.
   *
   * @since 1.7.0
   */
  budgetViolationDetails?: {
    /** Estimated cost that exceeded the budget */
    requestedCost: number;
    /** Budget limit that was exceeded */
    maxCostUsd: number;
    /** Provenance of `maxCostUsd` (HOK-3390, @since 1.59.0) */
    budgetSource?: BudgetSource;
    /** Operating mode at time of violation (normal, constrained, survival) */
    operatingMode: 'normal' | 'constrained' | 'survival';
    /** Whether the router attempted to downgrade models to fit budget */
    attemptedDowngrade: boolean;
    /** Cheapest available model combination and its cost */
    cheapestOption?: {
      totalCost: number;
      wouldStillExceed: boolean;
    };
  };

  /** Budget constraints applied during routing and execution. */
  constraints?: EvalConstraints;

  /** Wavemill router benchmark score: successful completions that stayed under budget. */
  workflow_success_rate_under_budget?: number;

  /** Wavemill router benchmark diagnostics and coverage metrics. */
  wavemill_router_diagnostics?: WavemillRouterDiagnostics;

  /** Wavemill router scorer metadata for replay/prospective measurement. */
  wavemill_router_scoring?: WavemillRouterScoringMetadata;

  /**
   * Shadow-only subagent model economics policy report.
   *
   * Captures proposed planner/coder/reviewer assignment, expected economics,
   * actual executed route evidence, abstentions, and non-causal vs paired
   * evidence distinctions. Evaluators may write this field, but routers and
   * launchers must not consume it to force model selection.
   *
   * @since 1.50.0
   */
  subagent_model_economics_policy?: EvalSubagentModelEconomicsPolicyReport;

  /**
   * Task trace correlation ID linking this eval record to the lifecycle
   * event stream in `features/<slug>/trace.jsonl` (HOK-2259).
   *
   * @since 1.29.0
   */
  traceId?: string;

  /**
   * Diagnostics for the feature-outcome artifact consumption path (HOK-2262).
   *
   * Records whether a feature-state or feature-outcome artifact was found,
   * whether it was valid, and what normalized outcome fields it contained.
   * Allows export consumers to distinguish ineligible-due-to-missing-outcome
   * from ineligible-due-to-failed-outcome without altering reconstruction logic.
   *
   * @since 1.30.0
   */
  featureOutcomeDiagnostics?: FeatureOutcomeDiagnostics;

  /**
   * Exploration source for this row. Absent value is equivalent to `'live'`.
   *
   * Counterfactual rows are produced by
   * `shared/lib/native-agent/counterfactual-runner.ts` from a replayed
   * decision point and must not be consumed by live routing.
   *
   * @since 1.51.0
   */
  decision_source?: EvalDecisionSource;

  /**
   * When `decision_source === 'counterfactual'`, the `id` of the live baseline
   * row this counterfactual branch was forked from.
   *
   * @since 1.51.0
   */
  source_decision_id?: string;

  /**
   * Deterministic replay fidelity score in `[0, 1]`. Values below `1.0`
   * indicate one or more `replay_non_fidelity_reasons` fired during replay.
   *
   * @since 1.51.0
   */
  replay_fidelity?: number;

  /**
   * Stable machine-readable reasons the replay failed to reach fidelity `1.0`.
   * Empty or absent when the replay was perfect. Additive: readers must
   * tolerate unknown codes.
   *
   * @since 1.51.0
   */
  replay_non_fidelity_reasons?: ReplayNonFidelityReason[];

  /**
   * Free-form provenance tag naming the exploration policy that produced this
   * counterfactual row (e.g. `'deterministic-baseline'`, `'enumerate-all'`,
   * `'epsilon-greedy:eps=0.1'`).
   *
   * @since 1.51.0
   */
  policy_source?: string;

  /** Optional extensibility bag for additional metadata */
  metadata?: Record<string, unknown>;
}
