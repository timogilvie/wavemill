import type { BudgetExhaustedFact } from './native-agent/budget-exhaustion.ts';
import type { NativeStageTimeSplit } from './native-agent/stage-time-split.ts';
import { canonicalFailureKind } from './failure-policy.ts';

/**
 * Attribution vocabulary for failed arms: which kinds the mill can name, so
 * reliability metrics can assign a fault class. `ArmFailureKind` is derived
 * from this list, so runtime validators read it instead of keeping a copy.
 * Being in this list does NOT make a kind terminal — whether a failure parks
 * or retries is decided only by `TERMINAL_ALLOWLIST` in `failure-policy.ts` (HOK-3176).
 */
export const ARM_FAILURE_KINDS = [
  'context-exhausted',
  'context-window-exceeded',
  'invalid-model-id',
  'provider-rate-limited',
  'provider-quota-exhausted',
  'provider-transient-error',
  'provider-credit-exhausted',
  'provider-config-error',
  'claude-auth-environment-error',
  'recovery_contract_unavailable',
  'tool-use-unsupported',
  'empty-model-turn',
  'native-provider-error',
  'codex-model-retirement',
  // HOK-3358: harness-agnostic (`native-completion-protocol` was the pre-rename
  // spelling and is still accepted via `KIND_ALIASES`). "Completion artifact
  // contradicts the delivered work" — model-fault, regardless of harness.
  'completion-protocol',
  // Typed native stage-failure kinds (HOK-3064). `native-stage-timeout` is the
  // one budget-exhaustion kind for every native stage (HOK-3362); its fault
  // class is derived from the `budgetExhausted` fact, never fixed. Historical
  // spellings (`native-review-timeout`, `planning-turn-limit`) resolve to it
  // through `KIND_ALIASES`. An explicit abort or a policy denial is our own
  // choice and never model signal.
  'native-stage-timeout',
  'policy-denied',
  'cancelled',
  'native-unclassified',
  // HOK-3128: a tracked no-PR arm showed no agent progress past the stall
  // grace, so the tend gate / resolver retired it to release its sibling.
  'sibling-stalled',
  // HOK-3147: a challenge arm's Ready was terminally exhausted while its
  // sibling was green. `ready-exhausted` means real checks stayed red after
  // remediation/rechecks ran out (model-attributable); `ready-transition-failed`
  // means checks passed but a handoff transition (route-stamp, review identity,
  // label, GitHub API) failed; `ready-unattributed` means no typed cause was
  // recorded (update-from-base conflict, missing/unparseable ready result).
  'ready-exhausted',
  'ready-transition-failed',
  'ready-unattributed',
  // HOK-3154: a challenge arm's Ready launch was refused by the review gate
  // (`pending-ready-recheck`) while its sibling was green. The review artifact
  // can never pass the readiness gate, so retiring the arm releases the sibling
  // the same way HOK-3147's ready-exhausted kinds do. `review-malformed-response`
  // and `review-not-ready` are model-attributable (the reviewer delivered output
  // but failed to produce a usable verdict). `review-identity-mismatch` and
  // `review-unattributed` are harness/identity failures that retire the arm as
  // an invalid challenge (no winner; tend's `challenge-void` releases the
  // survivor once the retired PR is closed). `review-no-output` already exists
  // above.
  'review-malformed-response',
  'review-not-ready',
  'review-identity-mismatch',
  'review-unattributed',
  // HOK-3156: the arms' routes drifted after sealing (a non-varied role or
  // depth differs) and the one-variable preflight retired the pair before
  // comparison. The harness produced the drift, so no model is forfeited.
  'route-drift',
  // HOK-3156: the pre-review one-variable preflight found the arms' launch
  // routes differing beyond the varied stage and collapsed the pair before the
  // varied stage ran. Same harness-fault semantics as `route-drift`.
  'multiple-varied-roles',
  // HOK-3129: recurring native arm-failure signatures the classifier used to
  // default into `native-unclassified`. All are model-attributable (the
  // provider delivered output; the model failed to produce usable content).
  // The suffixed `planning-artifact-invalid:<reason>` form is emitted by the
  // shell classifier and matched via a startsWith guard — the taxonomy itself
  // only holds the base variant. (`planning-turn-limit` collapsed into
  // `native-stage-timeout`, HOK-3362.)
  'planning-artifact-invalid',
  'review-no-output',
  'coding-exited-without-result',
  // HOK-3531: the coding model ended its own turn alive, with no terminal
  // result and no blocked-completion note. Distinct from
  // `coding-exited-without-result` (process death or harness hold): the
  // stamp has already screened those paths out of this kind, so this one is
  // unconditionally model-fault.
  'coding-stopped-incomplete',
  // HOK-3509: a GitHub call failed because the API rate limit is exhausted.
  // An external dependency fault; never model signal.
  'github-rate-limited',
] as const;

export type ArmFailureKind = (typeof ARM_FAILURE_KINDS)[number];

export type ArmFaultClass =
  | 'harness-fault'
  | 'selection-fault'
  | 'provider-fault'
  | 'model-fault'
  | 'unknown-fault';

/**
 * The `artifacts.exitEvidence` shape attribution reads (HOK-3382, HOK-3746).
 * Structural, so a stage-result reader can pass its evidence without this module
 * depending on the heavy stage-result module.
 */
export interface ArmFaultExitEvidence {
  reason?: string | null;
  harnessHold?: unknown;
  /** HOK-3746: null = no launch row (nothing recorded); false = a launch row
   *  exists but its sessionRef never resolved past `pending:` (the agent
   *  process never started). */
  sessionStarted?: boolean | null;
  /** HOK-3746: the agent's own transcript/hook recorded it stopping (idle or
   *  error) before a terminal result existed — a voluntary stop, not a
   *  process exit. */
  ownTurnEnded?: boolean;
}

/** True only for a fully-formed harness hold (`toolName`/`toolCallId`/`startedAt`). */
export function isHarnessHoldEvidence(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return false;
  const hold = value as Record<string, unknown>;
  return typeof hold.toolName === 'string' && hold.toolName.length > 0
    && typeof hold.toolCallId === 'string' && hold.toolCallId.length > 0
    && typeof hold.startedAt === 'string' && hold.startedAt.length > 0;
}

export type ChallengeArmSide = 'primary' | 'challenger';

export interface ChallengeArmFailure {
  side: ChallengeArmSide;
  model: string;
  stage?: string;
  failureKind?: string;
  faultClass?: ArmFaultClass;
  detail?: string;
}

/**
 * Share thresholds for the budget-exhaustion fault rule (HOK-3362, extended
 * HOK-3380). Each share is `bucket / split.totalMs` (or, for the two
 * provider-wait rules before a split exists, `providerWaitMs / wallClockMs`);
 * `wallClockMs` here is the elapsed measurement on the fact, not a deadline.
 */
export const BUDGET_FAULT_SHARE_THRESHOLDS = Object.freeze({
  /** Wait share at or above which a budget run that also hit provider errors is charged to the provider. */
  providerDominatedWait: 0.5,
  /** Wait share at or above which a model-time run that never got past its first turn is charged to the provider. */
  stalledRequestWait: 0.9,
  /** Harness-tool-time share of a model-time stop at or above which the run is charged to the harness, not the model. */
  harnessDominatedTool: 0.5,
  /** Unknown-time share of a model-time stop at or above which whose time it was cannot be told. */
  unknownDominated: 0.5,
});

/** @deprecated use {@link BUDGET_FAULT_SHARE_THRESHOLDS}.providerDominatedWait */
export const PROVIDER_DOMINATED_WAIT_SHARE = BUDGET_FAULT_SHARE_THRESHOLDS.providerDominatedWait;
/** @deprecated use {@link BUDGET_FAULT_SHARE_THRESHOLDS}.stalledRequestWait */
export const STALLED_REQUEST_WAIT_SHARE = BUDGET_FAULT_SHARE_THRESHOLDS.stalledRequestWait;

/**
 * The one budget-exhaustion fault rule (HOK-3362, extended HOK-3380). The
 * class is derived from the fact's progress evidence and — for a model-time
 * stop — the {@link NativeStageTimeSplit} derived from the session
 * transcript, never stored as primary (HOK-3338 rule 3), so every stage —
 * planning, coding, review — gets the same answer for the same evidence:
 *
 * | # | Evidence                                                                    | Class          |
 * |---|------------------------------------------------------------------------------|----------------|
 * | 1 | no fact / no progress                                                        | unknown-fault  |
 * | 2 | split, retries > 0 and provider share ≥ 0.5                                  | provider-fault |
 * | 3 | split, model_time, ≤ 1 turn and provider share ≥ 0.9                        | provider-fault |
 * | 4 | split, model_time and harness-tool share ≥ 0.5                              | harness-fault  |
 * | 5 | model_time and (no split, or unknown share ≥ 0.5)                           | unknown-fault  |
 * | 6 | ≥ 1 turn and ≥ 1 tool call (the agent kept making progress)                  | model-fault    |
 * | 7 | otherwise                                                                     | unknown-fault  |
 *
 * Rules 4–5 (the time-split rules) apply only to `model_time`: tool execution
 * does not consume a turn, tool-call, token or cost budget, so those kinds
 * keep the progress rule (6) whatever the split says.
 *
 * Rule 5 is a deliberate behaviour change (HOK-3380): a historical
 * model-time fact with no stream pointer moves from `model-fault` to `unknown-fault` —
 * the "missing input gives unknown" rule, and exactly the rows HOK-3374
 * showed were mis-charged (harness tool time charged to the model because
 * nothing distinguished it from "the model kept going"). Count budgets
 * (turn/tool_call/token/cost) with no split keep `model-fault` via rule 6.
 *
 * Generation time counts as model time (the split cannot separate it from
 * true provider latency, same as before HOK-3380) — the provider-wait rules
 * (2–3) fire only on a request that actually failed or is still in flight.
 */
export function deriveBudgetExhaustionFaultClass(
  fact: BudgetExhaustedFact | null | undefined,
  split?: NativeStageTimeSplit | null,
): ArmFaultClass {
  if (!fact?.progress) return 'unknown-fault';
  const progress = fact.progress;

  if (split && split.totalMs > 0) {
    // allow-failure-policy: the one fault rule applying BUDGET_FAULT_SHARE_THRESHOLDS to a bucket nativeStageTimeSplit already derived — not a private re-derivation of the split (HOK-3380)
    const providerShare = split.providerWaitMs / split.totalMs;
    if ((progress.providerErrorRetries ?? 0) > 0 && providerShare >= BUDGET_FAULT_SHARE_THRESHOLDS.providerDominatedWait) {
      return 'provider-fault';
    }
    if (fact.kind === 'model_time' && progress.turnsCompleted <= 1 && providerShare >= BUDGET_FAULT_SHARE_THRESHOLDS.stalledRequestWait) {
      return 'provider-fault';
    }
    if (fact.kind === 'model_time') {
      // allow-failure-policy: same as providerShare above — threshold share over an already-derived split bucket (HOK-3380)
      const harnessShare = split.harnessToolMs / split.totalMs;
      if (harnessShare >= BUDGET_FAULT_SHARE_THRESHOLDS.harnessDominatedTool) {
        return 'harness-fault';
      }
    }
  }
  if (fact.kind === 'model_time') {
    const unknownShare = split && split.totalMs > 0 ? split.unknownMs / split.totalMs : 1;
    if (!split || unknownShare >= BUDGET_FAULT_SHARE_THRESHOLDS.unknownDominated) {
      return 'unknown-fault';
    }
  }
  if (progress.turnsCompleted >= 1 && progress.toolCallsExecuted >= 1) {
    return 'model-fault';
  }
  return 'unknown-fault';
}

/**
 * Classify terminal arm failures without feeding them into the quality corpus.
 *
 * Reliability is recorded for every failed arm. Model quality remains limited to
 * real EvalRecords; only future consumers that explicitly opt into
 * qualitySignalEligible should treat provider/model faults as model signal.
 * Harness, selection, and unknown faults are intentionally excluded so routing
 * does not learn to avoid a model because of our configuration or scheduling.
 */
export function classifyArmFault(input: {
  failureKind?: string | null;
  detail?: string | null;
  /** HOK-3362: the typed fact a budget-exhaustion failure carries. */
  budgetExhausted?: BudgetExhaustedFact | null;
  /** HOK-3380: the derived transcript time split for a budget-exhaustion failure. */
  timeSplit?: NativeStageTimeSplit | null;
  /**
   * HOK-3382: the attempt's `artifacts.exitEvidence`. Typed evidence, never a
   * detail-string sniff — a settled-without-result failure that carries a
   * harness hold is the harness's, not the model's.
   */
  exitEvidence?: ArmFaultExitEvidence | null;
  /**
   * HOK-3509: when a fleet incident covers this failure, its fleet fault
   * class wins over any per-attempt derivation. The attempt is a shared
   * cause (same endpoint/dependency hitting many tasks), so routing must
   * not read it as model signal. `cancelled` and `policy-denied` stay
   * harness-fault anyway, so there is no override for them.
   */
  fleetCause?: { fleetFaultClass: 'harness-fault' | 'provider-fault' } | null;
}): ArmFaultClass {
  const failureKind = input.failureKind ?? '';
  const detail = (input.detail ?? '').toLowerCase();

  // HOK-3509: a fleet cause rewrites attribution from the per-attempt rule.
  if (input.fleetCause && failureKind !== 'cancelled' && failureKind !== 'policy-denied') {
    return input.fleetCause.fleetFaultClass;
  }

  // HOK-3362: one budget-exhaustion kind. Historical spellings
  // (`native-review-timeout`, `planning-turn-limit`) canonicalise to it, and
  // the class is derived from the fact — a row without one stays unattributed.
  if (canonicalFailureKind(failureKind) === 'native-stage-timeout') {
    return deriveBudgetExhaustionFaultClass(input.budgetExhausted, input.timeSplit);
  }

  // HOK-3129: the shell classifier emits `planning-artifact-invalid:<reason>`
  // with the structural reason suffix preserved for selection-health. Match the
  // base variant without enumerating every suffix.
  if (failureKind.startsWith('planning-artifact-invalid')) {
    return 'model-fault';
  }

  switch (failureKind) {
    case 'codex-model-retirement':
      return 'harness-fault';
    case 'context-exhausted':
    case 'context-window-exceeded':
    case 'invalid-model-id':
    case 'empty-model-turn':
    case 'provider-credit-exhausted':
    case 'provider-config-error':
    case 'claude-auth-environment-error':
    case 'recovery_contract_unavailable':
    case 'openrouter-credits-exhausted':
      return 'harness-fault';
    // Our own policy stopped the run (mutation/network denial) or an operator/
    // orchestrator cancelled it — never model or provider quality evidence.
    case 'policy-denied':
    case 'cancelled':
    // A GitHub approval/branch-protection gate is repository policy (HOK-3176).
    case 'operator-gate':
      return 'harness-fault';
    case 'tool-use-unsupported':
    case 'varied_model_unresolvable':
      return 'selection-fault';
    case 'provider-rate-limited':
    case 'provider-quota-exhausted':
    case 'provider-transient-error':
      return 'provider-fault';
    // HOK-3509: an external dependency (GitHub API) is rate-limiting us;
    // never a model signal. Grouped with provider faults for attribution.
    case 'github-rate-limited':
      return 'provider-fault';
    case 'native-provider-error':
      if (/(finish_reason|malformed|truncated stream|stream ended without|invalid response|unusable result)/.test(detail)) {
        return 'model-fault';
      }
      if (/(5\d\d|server error|overloaded|bad gateway|unavailable|service unavailable|gateway timeout|upstream)/.test(detail)) {
        return 'provider-fault';
      }
      return 'unknown-fault';
    // The model violated the coding completion/tool protocol (typed
    // no_completion_artifact / invalid_completion_artifact handoff): the
    // provider delivered output, so this is model quality signal.
    // HOK-3358: harness-agnostic (was `native-completion-protocol`).
    case 'completion-protocol':
      return 'model-fault';
    // HOK-3492: the task's one recorded spend budget was exhausted by the
    // model-driven work across its owned sessions. The authoritative fault
    // class for a cost-kind budget fact still comes from
    // `deriveBudgetExhaustionFaultClass` when the fact is present; this case
    // keeps the terminal-cause metadata honest when only the code is known.
    case 'task-budget-exhausted':
      return 'model-fault';
    // HOK-3128: the mill lost track of a no-PR arm (no agent evidence past the
    // stall grace). Nothing proves the model was at fault, so keep it out of
    // quality signal.
    case 'sibling-stalled':
      return 'harness-fault';
    // HOK-3147: the arm's PR stayed red after Ready remediation and rechecks
    // were exhausted — the model's own output failed CI.
    case 'ready-exhausted':
      return 'model-fault';
    // HOK-3147: Ready's checks passed (or no typed red-check cause exists) but
    // the arm could not be handed off. These are retired as invalid challenges
    // and never become model signal.
    case 'ready-transition-failed':
    case 'ready-unattributed':
      return 'harness-fault';
    // HOK-3154: Ready launch was refused by the review gate while the sibling
    // was green. `review-malformed-response` and `review-not-ready` are
    // model-attributable (the reviewer delivered output but failed to produce a
    // usable verdict), parallel to `review-no-output`. `review-identity-mismatch`
    // and `review-unattributed` are harness/identity failures (the reviewer
    // identity could not be proven, so no winner can be forfeited).
    case 'review-malformed-response':
    case 'review-not-ready':
      return 'model-fault';
    case 'review-identity-mismatch':
    case 'review-unattributed':
      return 'harness-fault';
    // HOK-3156: route drift is produced by re-routing, never by the model.
    case 'route-drift':
    case 'multiple-varied-roles':
      return 'harness-fault';
    // HOK-3129: the reviewer finished without findings or a terminal verdict;
    // the coding agent exited leaving a durable-commit-preserved interruption.
    // Both are model-attributable (the provider delivered output; the model
    // failed to produce usable content).
    case 'review-no-output':
      return 'model-fault';
    // HOK-3382, HOK-3746: a settled-without-result coding attempt is model-fault
    // *unless* its typed exit evidence proves a harness hold (an open tool call
    // the recovery controller settled) or a never-started session (session never
    // resolved past pending:). The class is derived from evidence, the same move
    // HOK-3362 made for `native-stage-timeout` — never a detail substring, so the
    // mill stops charging a wedged harness to the model.
    // HOK-3747: also harness-fault when the exit reason is "operator-quit"
    // (from stage_agent_teardown), as the controller caused the exit intentionally.
    case 'coding-exited-without-result':
      return (isHarnessHoldEvidence(input.exitEvidence?.harnessHold)
        || input.exitEvidence?.sessionStarted === false
        || input.exitEvidence?.reason === 'operator-quit')
        ? 'harness-fault'
        : 'model-fault';
    // HOK-3531: the coding model ended its own turn alive with no terminal
    // result — a voluntary stop. Unlike `coding-exited-without-result`, the
    // stamp has already screened the harness-hung path out of this kind, so
    // this case does not consult `exitEvidence.harnessHold`.
    case 'coding-stopped-incomplete':
      return 'model-fault';
    // HOK-3129: the planning artifact failed structural validation (both the
    // base variant and the pre-suffix startsWith branch above). Model-fault
    // only reaches this arm when the suffixed form was not emitted.
    case 'planning-artifact-invalid':
      return 'model-fault';
    // Unattributed failures stay excluded from quality signal so routing
    // never learns from evidence-free classifications.
    case 'native-unclassified':
      return 'unknown-fault';
    default:
      return 'unknown-fault';
  }
}

export function parseAbortFailureKind(abortReason?: string | null): string | null {
  if (!abortReason) {
    return null;
  }
  const trimmed = abortReason.trim();
  if (trimmed === 'varied_model_unresolvable') {
    return trimmed;
  }
  // Legacy literal emitted before HOK-3064 typed the exhaustion reason as
  // `retry_exhausted:native-review-timeout`. Keep it parseable so previously
  // recorded aborts classify correctly when reprocessed.
  if (trimmed === 'review_timeout_exhausted') {
    return 'native-review-timeout';
  }
  const match = /^(?:terminal_stage_failure|terminal_launch_failure|retry_exhausted|invalid_challenge):(.+)$/.exec(trimmed);
  return match?.[1]?.trim() || null;
}

/**
 * Arm-failure kinds that retire an arm as an invalid challenge: an
 * infrastructure/identity failure that resolves the pair without a winner
 * (never a forfeit). These were spelled `invalid_challenge:<kind>` before
 * HOK-3358 normalized every arm termination to `terminal_stage_failure:<kind>`;
 * membership is decided by kind, not prefix, so both spellings classify the
 * same.
 */
export const INVALID_CHALLENGE_KINDS: ReadonlySet<ArmFailureKind> = new Set<ArmFailureKind>([
  'ready-transition-failed',
  'ready-unattributed',
  'review-identity-mismatch',
  'review-unattributed',
  'route-drift',
  'multiple-varied-roles',
]);

/**
 * True when an arm's `challengeAborted` reason retires it as an invalid
 * challenge (HOK-3147). The reason prefix is irrelevant — the HOK-3358
 * recorder normalizes every termination to `terminal_stage_failure:<kind>`,
 * so we parse the kind and look it up in `INVALID_CHALLENGE_KINDS`. Legacy
 * `invalid_challenge:*` rows still parse through the same path.
 */
export function isInvalidChallengeAbort(abortReason?: string | null): boolean {
  const raw = (abortReason ?? '').trim();
  if (!raw) return false;
  // Legacy prefix-match keeps rows that pre-date the kind-based taxonomy
  // (e.g. `invalid_challenge:route-drift` written before HOK-3358 renamed the
  // kind set) classifying correctly even if their suffix is not a declared
  // kind.
  if (raw.startsWith('invalid_challenge:')) return true;
  const kind = parseAbortFailureKind(raw);
  if (!kind) return false;
  return INVALID_CHALLENGE_KINDS.has(kind as ArmFailureKind);
}

export function isModelQualitySignal(faultClass: ArmFaultClass): boolean {
  return faultClass === 'model-fault' || faultClass === 'provider-fault';
}

export function faultClassReason(faultClass: ArmFaultClass): string {
  switch (faultClass) {
    case 'harness-fault':
      return 'the harness misconfigured or overfed a capable model';
    case 'selection-fault':
      return 'the model was never eligible for this stage';
    case 'provider-fault':
      return 'the upstream provider failed or throttled the request';
    case 'model-fault':
      return 'the model produced an unusable result';
    case 'unknown-fault':
      return 'the failure could not be attributed confidently';
  }
}

export function describeArmFailure(input: {
  role: ChallengeArmSide;
  model: string;
  stage?: string | null;
  failureKind?: string | null;
  faultClass?: ArmFaultClass | null;
  detail?: string | null;
}): string {
  const role = input.role === 'primary' ? 'Primary' : 'Challenger';
  const stage = input.stage ? ` at ${input.stage}` : '';
  const kind = input.failureKind || 'unknown failure';
  const fault = input.faultClass ? ` (${input.faultClass} - ${faultClassReason(input.faultClass)})` : '';
  return `${role} arm (${input.model || 'unknown'}) failed${stage}: ${kind}${fault}.`;
}
