/**
 * The single failure policy (HOK-3176): every stage gate — planning, coding,
 * review, Ready, tend rebase/checks/merge, eval — asks this module what to do
 * with a failure.
 *
 * | Class          | Decided by                                   | Action                                    |
 * | -------------- | -------------------------------------------- | ----------------------------------------- |
 * | `terminal`     | {@link TERMINAL_ALLOWLIST} only              | park / retire                             |
 * | `code-failure` | recognised test/guard/conflict signatures    | send to remediation with the excerpt      |
 * | `retryable`    | DEFAULT — including unknown / novel strings  | bounded retry → one fresh relaunch →      |
 * |                |                                              | escalate to needs-user with full evidence |
 *
 * The inversion is the point: before HOK-3176 a failure the mill did not
 * recognise parked the task (`native-unclassified` → needs-user, first tend
 * rebase failure → `wm:blocked`), so every new error string became a new
 * classifier patch (HOK-3129, 3155, 3163, 3169, 3170). Now an unrecognised
 * string retries, and only an explicit, tested allowlist entry can park.
 *
 * Retries go through `bounded-retry.sh` (never a private counter), keyed on
 * (head, base) per HOK-3103, and exhaustion writes the HOK-3172 condition
 * companion so an escalation never latches: a new head or an operator event
 * expires it.
 *
 * Kind *detection* (turning raw detail text into a stable kind such as
 * `provider-credit-exhausted`) also lives here so the shell monitor and the
 * TS gates share one ladder; the shell reaches it through
 * `tools/failure-policy-cli.ts` (`failure_policy_decide` in
 * `wavemill-common.sh`). Fault-class *attribution* for reliability metrics
 * stays in `arm-failure-taxonomy.ts` — attribution is not a terminal decision.
 */
import type { ArmFailureKind, ArmFaultClass, ArmFaultExitEvidence } from './arm-failure-taxonomy.ts';
import { classifyArmFault, isModelQualitySignal } from './arm-failure-taxonomy.ts';
import type { CiFailureCategory } from './ci-failure-classifier.ts';
import { classifyProviderError } from './native-agent/provider-error-classifier.ts';
import { classifyGitHubCallFailure } from './github.ts';
import { isDeterministicLaunchRefusal } from './stage-launchability.ts';

export type FailureClass = 'terminal' | 'code-failure' | 'retryable';

/**
 * Where a model-attributed failure is proven from (HOK-3143 shape).
 * `provider-response` — the provider reported the model behind the failing
 * turn; `attested` — a certification identity attests it. Eval failures
 * never carry this: the eval harness runs the judge, not the arm's model.
 */
export type ExecutionEvidence =
  | { source: 'provider-response' | 'attested'; model: string }
  | { status: 'direct'; model: string }; // Stage resolver verdict across all harnesses.

/** Typed evidence from the async job layer (`job-tracker.ts` / monitor poll). */
export interface JobEvidence {
  /** The job's settlement reason (e.g. `no_result_file`, `timed_out`). */
  reason: string | null;
  exitCode: number | null;
  /** Bounded log tail; appended to the detail used for kind detection. */
  excerpt: string | null;
}

/**
 * Whether the failure may be charged to a model at all (HOK-3255).
 * `model` requires proof; `unattributed` is the default and the only value an
 * infrastructure signal (missing file, timeout, retry exhaustion) can produce.
 */
export type FailureAttribution = 'model' | 'unattributed';

export type FailureStage = 'planning' | 'coding' | 'review' | 'ready' | 'tend' | 'eval';

/** An allowlisted cause. Only entries in {@link TERMINAL_ALLOWLIST} may map to `terminal`. */
export interface TerminalCause {
  /** Stable failure kind, as recorded in abort reasons and stage results. */
  code: string;
  /** Why retrying cannot change the outcome (one sentence). */
  reason: string;
  /** Reliability attribution, mirrored from `classifyArmFault`. */
  faultClass: ArmFaultClass;
  /** `failure-policy.test.ts` case that pins this entry. Enforced by the suite. */
  testRef: string;
  /**
   * Terminal for tracked challenge arms only. These preserve existing pair
   * forfeit / void semantics (HOK-3147/3154/3128) without parking a
   * non-challenge task on the same cause.
   */
  challengeOnly?: boolean;
}

export interface FailureEvidence {
  stage: FailureStage;
  /** Typed kind when the stage emitted one (envelope, handoff, abort reason). */
  failureKind?: string | null;
  /** Raw error text / stage note; used for kind detection when no typed kind exists. */
  detail?: string | null;
  /** Typed coding handoff reason (`.coding-failure-handoff.json`). */
  handoffReason?: string | null;
  /** CI classification from `ci-failure-classifier.ts`, when the failure is a red check. */
  ciCategory?: CiFailureCategory | null;
  /** The failing task is a tracked challenge arm. */
  challengeArm?: boolean;
  /** Typed evidence from an async job settlement; used when no typed kind exists. */
  job?: JobEvidence | null;
  /** Proof of which model's output the failure belongs to (HOK-3143 shape). */
  executionEvidence?: ExecutionEvidence | null;
  /** A current fleet incident that owns this settled attempt (HOK-3509). */
  fleetCause?: { fleetFaultClass: 'harness-fault' | 'provider-fault' } | null;
  /**
   * The recorded native budget fact (HOK-3362), when the stage wrote one. Its
   * `kind: 'cost'` is the task-budget exhaustion HOK-3492 made terminal —
   * another run cannot change how much the task may spend.
   */
  budgetExhausted?: { kind?: string | null } | null;
  /**
   * HOK-3654: the typed (reason, certification) pair from a launch refusal.
   * When set, `classifyFailure` checks certification first (transient infra
   * failures), then `isDeterministicLaunchRefusal(reason)` for the route-reroute
   * bucket. Empty / unknown pairs are retryable by default (HOK-3176).
   */
  launchRefusal?: { reason?: string | null; certification?: string | null } | null;
  /**
   * HOK-3746: typed exit facts (sessionStarted, ownTurnEnded) from the stage
   * disposition. Used for kind detection when the detail text alone cannot
   * distinguish between different stop reasons (e.g., never-started session
   * vs. voluntary stop vs. process exit).
   */
  exitEvidence?: ArmFaultExitEvidence | null;
}

export interface FailureDecision {
  class: FailureClass;
  /** Detected or supplied failure kind (`native-unclassified` when nothing matched). */
  failureKind: string;
  /** Only when `class === 'terminal'`. */
  cause?: TerminalCause;
  /** Only when `class === 'retryable'`: the bounded-retry bucket that owns the budget. */
  retryBucket?: string;
  /** Only when `class === 'code-failure'`: the evidence remediation should start from. */
  codeFailureExcerpt?: string;
  rationale: string;
  /** Operator hint recorded with the failure and on escalation. */
  nextAction: string;
  /** Whether the failure may be charged to a model (HOK-3255 rule below). */
  attribution: FailureAttribution;
}

/**
 * Count of distinct failure kinds that parked a task before HOK-3176 — every
 * member of the old `TerminalFailureKind` union (29) took the needs-user /
 * `terminal_launch_failure:` path. Frozen: the acceptance criterion is that
 * {@link TERMINAL_ALLOWLIST} stays strictly below it.
 */
export const TERMINAL_CODES_BEFORE_HOK_3176 = 29;

/**
 * Explicit allowlist — the ONLY causes that may park a task. Every other kind,
 * including empty, unknown, and never-seen-before strings, is retryable.
 * Adding an entry requires a reason and a pinned test (`testRef`).
 */
export const TERMINAL_ALLOWLIST: readonly TerminalCause[] = Object.freeze([
  {
    code: 'recovery_contract_unavailable',
    reason: 'the saved route was positively refused by validation; identical replay cannot change it until an operator changes the route',
    faultClass: 'harness-fault',
    testRef: 'failure-policy.test.ts:terminal:recovery_contract_unavailable',
  },
  {
    code: 'policy-denied',
    reason: 'a mutation/network policy rejected the action; only an operator can widen the policy',
    faultClass: 'harness-fault',
    testRef: 'failure-policy.test.ts:terminal:policy-denied',
  },
  {
    code: 'cancelled',
    reason: 'an operator or the orchestrator cancelled the run; relaunching would override that decision',
    faultClass: 'harness-fault',
    testRef: 'failure-policy.test.ts:terminal:cancelled',
  },
  {
    code: 'provider-config-error',
    reason: 'the provider rejected auth or the model id; the same request fails until configuration changes',
    faultClass: 'harness-fault',
    testRef: 'failure-policy.test.ts:terminal:provider-config-error',
  },
  {
    code: 'claude-auth-environment-error',
    reason: 'Claude CLI selected an environment key that needs approval or has no credit; another launch cannot repair the account or authentication source',
    faultClass: 'harness-fault',
    testRef: 'failure-policy.test.ts:terminal:claude-auth-environment-error',
  },
  {
    code: 'context-window-exceeded',
    reason: 'the prompt exceeds the model context window; the identical relaunch overflows again',
    faultClass: 'harness-fault',
    testRef: 'failure-policy.test.ts:terminal:context-window-exceeded',
  },
  {
    code: 'tool-use-unsupported',
    reason: 'no provider endpoint serves tool use for this model; a selection fault no retry can fix',
    faultClass: 'selection-fault',
    testRef: 'failure-policy.test.ts:terminal:tool-use-unsupported',
  },
  {
    code: 'varied_model_unresolvable',
    reason: 'the varied challenge model can never pass launch preflight (HOK-2920)',
    faultClass: 'selection-fault',
    testRef: 'failure-policy.test.ts:terminal:varied_model_unresolvable',
  },
  {
    code: 'operator-gate',
    reason: 'GitHub requires an approval, security, or branch-protection gate that only an operator can satisfy',
    faultClass: 'harness-fault',
    testRef: 'failure-policy.test.ts:terminal:operator-gate',
  },
  {
    // HOK-3492: a cost-kind stop is the task's recorded budget being spent
    // across its owned sessions. Another run cannot change the ceiling, so it
    // must not spend a bounded-retry attempt.
    code: 'task-budget-exhausted',
    reason: "the task's one recorded spend budget is exhausted across its owned sessions; another run cannot change how much it may spend",
    faultClass: 'model-fault',
    testRef: 'failure-policy.test.ts:terminal:task-budget-exhausted',
  },
  // Challenge-only: existing pair-resolution semantics. Each is emitted only
  // after its own bounded-retry bucket is exhausted, so the retry already
  // happened upstream; re-retrying here would wedge the green sibling.
  {
    code: 'sibling-stalled',
    reason: 'a no-PR arm showed no agent progress past the stall grace; retiring it releases its sibling (HOK-3128)',
    faultClass: 'harness-fault',
    testRef: 'failure-policy.test.ts:terminal:challenge-only',
    challengeOnly: true,
  },
  {
    code: 'ready-exhausted',
    reason: "the arm's checks stayed red after Ready remediation and rechecks were exhausted (HOK-3147)",
    faultClass: 'model-fault',
    testRef: 'failure-policy.test.ts:terminal:challenge-only',
    challengeOnly: true,
  },
  {
    code: 'ready-transition-failed',
    reason: 'Ready passed but the handoff transition kept failing; the arm is void, not forfeit (HOK-3147)',
    faultClass: 'harness-fault',
    testRef: 'failure-policy.test.ts:terminal:challenge-only',
    challengeOnly: true,
  },
  {
    code: 'ready-unattributed',
    reason: 'Ready was exhausted without a typed cause; the arm is void, not forfeit (HOK-3147)',
    faultClass: 'harness-fault',
    testRef: 'failure-policy.test.ts:terminal:challenge-only',
    challengeOnly: true,
  },
  {
    code: 'review-malformed-response',
    reason: 'the reviewer kept emitting a malformed verdict while Ready refused to launch (HOK-3154)',
    faultClass: 'model-fault',
    testRef: 'failure-policy.test.ts:terminal:challenge-only',
    challengeOnly: true,
  },
  {
    code: 'review-not-ready',
    reason: 'the reviewer returned a genuine not_ready verdict while Ready refused to launch (HOK-3154)',
    faultClass: 'model-fault',
    testRef: 'failure-policy.test.ts:terminal:challenge-only',
    challengeOnly: true,
  },
  {
    code: 'review-identity-mismatch',
    reason: 'the review artifact names a different reviewer than the arm was assigned (HOK-3154)',
    faultClass: 'harness-fault',
    testRef: 'failure-policy.test.ts:terminal:challenge-only',
    challengeOnly: true,
  },
  {
    code: 'review-unattributed',
    reason: 'the reviewer identity behind a refused Ready launch could not be proven (HOK-3154)',
    faultClass: 'harness-fault',
    testRef: 'failure-policy.test.ts:terminal:challenge-only',
    challengeOnly: true,
  },
] satisfies TerminalCause[]);

/**
 * One operator-decision code (HOK-3360). A failure the policy names as needing
 * a human *now*, where retrying provably cannot change the outcome and no
 * bounded-retry bucket owns it. This is NOT a new terminal cause: no task
 * class changes, nothing parks that did not park before, and every entry is a
 * site that raised operator attention before HOK-3360. The one escalation step
 * (`escalate_operator_attention` / {@link isOperatorDecisionCode}) accepts an
 * `operator-decision` basis only when its code is listed here, so a caller
 * cannot page on a first occurrence by inventing a code. Each entry carries a
 * reason and a pinned test, exactly like {@link TERMINAL_ALLOWLIST}.
 */
export interface OperatorDecision {
  /** Stable code passed as the escalation basis argument. */
  code: string;
  /** Why retrying cannot change the outcome, so a human is the next step. */
  reason: string;
  /** Pinned test (`failure-policy.test.ts:operator-decision:<code>`). */
  testRef: string;
}

export const OPERATOR_DECISIONS: readonly OperatorDecision[] = Object.freeze([
  {
    code: 'review-blocker-dispute',
    reason: 'the review upheld a blocker the coder disputed and a human must resolve the disagreement',
    testRef: 'failure-policy.test.ts:operator-decision:review-blocker-dispute',
  },
  {
    code: 'merged-before-ready',
    reason: 'the PR merged before Release Readiness passed; this is an observation about history, so there is nothing to retry',
    testRef: 'failure-policy.test.ts:operator-decision:merged-before-ready',
  },
  {
    code: 'cross-pr-revert-unacknowledged',
    reason: 'the cross-PR revert guard blocked the merge; only an operator acknowledgement or a new head changes the verdict',
    testRef: 'failure-policy.test.ts:operator-decision:cross-pr-revert-unacknowledged',
  },
  {
    code: 'challenge-comparison-stale',
    reason: 'a compared pair whose record no longer satisfies Ready at the current heads; re-running Ready cannot change a settled comparison',
    testRef: 'failure-policy.test.ts:operator-decision:challenge-comparison-stale',
  },
  {
    code: 'operator-command-failed',
    reason: 'an operator-issued command (e.g. /re-review) failed to launch; the operator who issued it is the one waiting',
    testRef: 'failure-policy.test.ts:operator-decision:operator-command-failed',
  },
  {
    code: 'transition-code-failure',
    reason: 'Ready passed but a transition tool failed deterministically on mill code; the coder cannot be asked to fix mill code',
    testRef: 'failure-policy.test.ts:operator-decision:transition-code-failure',
  },
  {
    code: 'merge-residue',
    reason: 'disconnected git state after a merge needs a human; the next command is printed and no mill path can reconcile it',
    testRef: 'failure-policy.test.ts:operator-decision:merge-residue',
  },
  {
    code: 'stage-blocking-prompt',
    reason: 'a stage agent is parked at a recognised interactive prompt whose operatorAction only a human can answer (the one signature catalog is closed)',
    testRef: 'failure-policy.test.ts:operator-decision:stage-blocking-prompt',
  },
] satisfies OperatorDecision[]);

const OPERATOR_DECISION_BY_CODE: ReadonlyMap<string, OperatorDecision> = new Map(
  OPERATOR_DECISIONS.map((decision) => [decision.code, decision]),
);

/** The operator-decision entry for a code, or undefined when not listed. */
export function operatorDecisionFor(code: string | null | undefined): OperatorDecision | undefined {
  const trimmed = (code ?? '').trim();
  if (!trimmed) return undefined;
  return OPERATOR_DECISION_BY_CODE.get(trimmed);
}

/** True when `code` names a known {@link OPERATOR_DECISIONS} entry. */
export function isOperatorDecisionCode(code: string | null | undefined): boolean {
  return operatorDecisionFor(code) !== undefined;
}

/** Legacy spellings that resolve to one canonical kind before policy lookup. */
const KIND_ALIASES: Readonly<Record<string, string>> = {
  // HOK-3769: the review tool's Claude CLI call had no credentials.
  'review-cli-auth-failure': 'claude-auth-environment-error',
  'invalid-model-id': 'provider-config-error',
  'openrouter-credits-exhausted': 'provider-credit-exhausted',
  'provider-quota-exhausted': 'provider-credit-exhausted',
  'provider-rate-limited': 'provider-transient-error',
  // HOK-3362: one budget-exhaustion kind across native stages. The review
  // result keeps `native-review-timeout` as its failureCategory (the HOK-3019
  // escalation contract); historical planning rows used `planning-turn-limit`.
  'native-review-timeout': 'native-stage-timeout',
  'planning-turn-limit': 'native-stage-timeout',
  // HOK-3249: the typed review category for an overflow of the budgeted input.
  'native-context-window-exceeded': 'context-window-exceeded',
  // HOK-3358: operator aborts carry an actor-tagged typed kind; `cancelled` is
  // the default, with a harness-fault class. The legacy `operator_abort`
  // marker is retired — kept here only in case historical rows surface.
  operator_abort: 'cancelled',
  'operator-cancelled': 'cancelled',
  // HOK-3358: `completion-protocol` is the harness-agnostic spelling.
  'native-completion-protocol': 'completion-protocol',
};

export function canonicalFailureKind(kind: string | null | undefined): string {
  const trimmed = (kind ?? '').trim();
  if (!trimmed) return '';
  // `planning-artifact-invalid:<reason>` keeps its suffix for selection
  // health; policy only cares about the base kind.
  const base = trimmed.startsWith('planning-artifact-invalid') ? 'planning-artifact-invalid' : trimmed;
  return KIND_ALIASES[base] ?? base;
}

const TERMINAL_BY_CODE: ReadonlyMap<string, TerminalCause> = new Map(
  TERMINAL_ALLOWLIST.map((cause) => [cause.code, cause]),
);

/** The allowlist entry for a kind, honouring challenge-only scope. */
export function terminalCauseFor(kind: string | null | undefined, challengeArm = false): TerminalCause | undefined {
  const cause = TERMINAL_BY_CODE.get(canonicalFailureKind(kind));
  if (!cause) return undefined;
  if (cause.challengeOnly && !challengeArm) return undefined;
  return cause;
}

export function isTerminalKind(kind: string | null | undefined, challengeArm = false): boolean {
  return terminalCauseFor(kind, challengeArm) !== undefined;
}

// ── Kind detection ──────────────────────────────────────────────────────────

/** Typed coding handoff reasons that prove a completion-protocol violation. */
const COMPLETION_PROTOCOL_HANDOFF_REASONS = new Set(['no_completion_artifact', 'invalid_completion_artifact']);

/** Typed coding handoff reason for a budget stop (HOK-3362). */
const BUDGET_EXHAUSTED_HANDOFF_REASON = 'budget_exhausted';

/**
 * Native-loop signatures the provider classifier does not know, checked
 * BEFORE provider detection. Order matters: the most specific shapes first.
 */
const NATIVE_PRE_PROVIDER_SIGNATURES: ReadonlyArray<readonly [RegExp, string]> = [
  [/detected a custom api key in your environment|do you want to use this api key|credit balance (?:is )?too low|your account does not have enough credits|not logged in|please run \/login/, 'claude-auth-environment-error'],
  // HOK-3362: our own budget-stop detail (`describeBudgetExhaustion`) and the
  // pre-HOK-3362 planning notes. Checked first so a budget is never read as a
  // provider timeout.
  [/^native-stage-timeout:|native planning rejected before approval: turn_limit/, 'native-stage-timeout'],
  [/context-exhausted|contextexhaustederror/, 'context-exhausted'],
  [/context-window|context_length_exceeded/, 'context-window-exceeded'],
  [/no endpoints found.*tool use|supports? tool use|tool use.*not supported/, 'tool-use-unsupported'],
  [/empty-model-turn|reasoning-only.*turn|internal reasoning only/, 'empty-model-turn'],
  [/(?:^|\D)402 this request would|exceed your available credits|insufficient.*credit|quota/, 'provider-credit-exhausted'],
];

/**
 * HOK-3129 model-output signatures, checked AFTER provider detection so a
 * stacked message like "Native planning final artifact rejected: … (402
 * Payment Required)" still classifies as the provider fault.
 */
const NATIVE_POST_PROVIDER_SIGNATURES: ReadonlyArray<readonly [RegExp, string]> = [
  [/native review flow failed after.*findings/, 'review-no-output'],
];

const PLANNING_ARTIFACT_REJECTED = /native planning final artifact rejected:\s*([A-Za-z0-9_:-]+)?/i;

/**
 * HOK-3746: map stage to the kind when the agent's own turn ended (voluntary stop).
 */
const OWN_TURN_ENDED_KIND: Partial<Record<FailureStage, ArmFailureKind>> = {
  coding: 'coding-stopped-incomplete',
  review: 'review-no-output',
};

/**
 * Turn raw failure text into a stable kind. Precedence:
 *   1. typed handoff reason (never substring-matched): `budget_exhausted` is
 *      the one budget kind (HOK-3362), the completion-protocol reasons are
 *      `completion-protocol`;
 *   2. native-specific signatures, then the provider-error classifier, then
 *      HOK-3129 model-output signatures;
 *   3. `native-provider-error` when the handoff typed `provider_error`,
 *      otherwise `native-unclassified` — which is retryable, not terminal.
 */
export function detectFailureKind(detail: string | null | undefined, handoffReason?: string | null): string {
  if (handoffReason === BUDGET_EXHAUSTED_HANDOFF_REASON) {
    return 'native-stage-timeout';
  }
  if (handoffReason && COMPLETION_PROTOCOL_HANDOFF_REASONS.has(handoffReason)) {
    // HOK-3358: harness-agnostic spelling (`native-completion-protocol` was
    // the pre-rename name and still resolves through `KIND_ALIASES`).
    return 'completion-protocol';
  }
  // Commit SHAs ("preserved at 0c564d2") must not read as HTTP 5xx digits.
  const text = (detail ?? '').replace(/\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b/gi, '<sha>');
  const lower = text.toLowerCase();

  for (const [pattern, kind] of NATIVE_PRE_PROVIDER_SIGNATURES) {
    if (pattern.test(lower)) return kind;
  }
  // HOK-3509: a GitHub API rate-limit must not read as a model provider rate
  // limit. Run the shared classifier before the provider classifier.
  if (classifyGitHubCallFailure(text).category === 'rate_limit') {
    return 'github-rate-limited';
  }
  const providerKind = text ? classifyProviderError(text).kind : 'provider-unknown-error';
  if (providerKind !== 'provider-unknown-error' && providerKind !== 'provider-response-incomplete') {
    return providerKind;
  }
  for (const [pattern, kind] of NATIVE_POST_PROVIDER_SIGNATURES) {
    if (pattern.test(lower)) return kind;
  }
  const planning = PLANNING_ARTIFACT_REJECTED.exec(text);
  if (planning) {
    return planning[1] ? `planning-artifact-invalid:${planning[1]}` : 'planning-artifact-invalid';
  }
  if (providerKind === 'provider-response-incomplete') return providerKind;
  return handoffReason === 'provider_error' ? 'native-provider-error' : 'native-unclassified';
}

// ── Code-failure signatures ─────────────────────────────────────────────────

/**
 * Recognised code failures: the change itself is wrong, so the evidence goes
 * to remediation. Retrying the identical input would fail identically, but
 * this is not terminal either — a remediation commit is new information.
 */
const CODE_FAILURE_SIGNATURES: ReadonlyArray<RegExp> = [
  /\bCONFLICT\b.*(?:merge conflict|content|add\/add|modify\/delete|rename)/,
  /could not apply [0-9a-f]{7,}/i,
  /resolve all conflicts manually/i,
  /\bERR_TEST_FAILURE\b/,
  /^not ok \d+/m,
  /\b\d+\s*passed,\s*[1-9]\d*\s*failed\b/i,
  /\bdrift found\b/i,
  /\bconfig validation failed\b/i,
  // HOK-3361/HOK-3371: a transition tool's own contract assertion. The stamp
  // tool rejected the PR metadata shape it was handed — mill code, not the
  // arm's change — so retrying the phase cannot fix it and the excerpt must
  // reach the operator instead of spending the retry budget.
  /\bExpected resolved_model\b/,
  // HOK-3370: the publication seam refused a genuinely diverged remote head.
  // Conflict-shaped: the branch needs reconciling (remediation), and retrying
  // the identical publish would refuse identically.
  /refusing to overwrite the remote branch/,
];

/** Kinds a stage emits for red checks it already proved are the change's fault. */
const CODE_FAILURE_KINDS = new Set(['checks-failed', 'rebase-conflict']);

/**
 * Transient signatures that override a code-failure kind: a red check whose
 * log is a runner/network failure is infrastructure, not the change.
 */
const TRANSIENT_OVERRIDES: ReadonlyArray<RegExp> = [
  /\bECONNRESET\b|\bETIMEDOUT\b|\bEAI_AGAIN\b|socket hang up/,
  /connection (?:reset|refused|closed)/i,
  /not acquired by Runner|hosted runner encountered an error|runner (?:lost|has lost|was lost|disconnected)/i,
  // Alphanumeric-bounded so a hex commit SHA (`could not apply 502f14d...`)
  // never reads as an HTTP status.
  /(?<![0-9a-z])(?:502|503|504)(?![0-9a-z])|bad gateway|service unavailable|gateway timeout/i,
];

function firstMatchingLine(text: string, patterns: ReadonlyArray<RegExp>): string | null {
  for (const pattern of patterns) {
    if (pattern.test(text)) {
      const line = text.split('\n').find((candidate) => pattern.test(candidate));
      return (line ?? text).trim().slice(0, 400);
    }
  }
  return null;
}

function excerpt(text: string, maxChars = 4000): string {
  return text.length <= maxChars ? text : text.slice(text.length - maxChars);
}

// ── Next actions ────────────────────────────────────────────────────────────

const NEXT_ACTIONS: Readonly<Record<string, string>> = {
  'claude-auth-environment-error': 'remove unintended Anthropic credentials from the Claude CLI environment or replenish the explicitly selected key account, then resume the stage',
  'review-cli-auth-failure': "the review tool's Claude CLI call found no credentials: authenticate Claude as the mill user (`claude` then /login in the mill shell, see docs/cloud-host.md step 3), then trigger manual re-review",
  recovery_contract_unavailable: 'inspect the saved route and validator reason; use wavemill reroute for an audited replacement, then resume',
  'context-exhausted': 'session compacted to the floor and still overflowed; re-launch on a larger-context model or split the task',
  'context-window-exceeded': 'relaunch with compressed context or a larger-context model; the prompt exceeded the model context window',
  'provider-config-error': 'check provider auth/model configuration, then rerun. The provider rejected the request',
  'provider-credit-exhausted': 'top up OpenRouter credits at https://openrouter.ai/credits',
  'provider-transient-error': 'transient upstream failure. Start the phase again',
  'native-stage-timeout': 'the native stage exhausted its wall-clock/turn/tool-call/token/cost budget; the recorded budgetExhausted fact decides the fault class. The stage relaunches under its bounded retry (review relaunches the pinned reviewer with an escalated timeout)',
  'task-budget-exhausted': "the task's one recorded spend budget is exhausted across its owned sessions; a relaunch cannot change the ceiling. Inspect the spent sessions, or raise the task budget deliberately and start a new attempt",
  'policy-denied': 'a mutation/network policy rejected the run (harness fault, not a model/provider signal). Review the policy decision before relaunching',
  cancelled: 'the run was cancelled by an operator or the orchestrator (not a model/provider signal). Relaunch the phase when ready',
  'empty-model-turn': 'relaunch native coding; the runtime exhausted bounded continuation after empty model turns',
  'completion-protocol': "model ended the phase without a valid completion artifact (protocol violation, not a provider fault) - check the model's structured tool-call compatibility before relaunching",
  'ready-exhausted': 'the arm stayed red after Ready remediation and re-checks were exhausted; it was retired (forfeit) so its green sibling proceeds. Inspect the failed checks on the closed PR',
  'ready-transition-failed': "Ready's checks passed but a handoff transition (route-stamp, review identity, label, GitHub API) kept failing; the arm was retired as an invalid challenge (no model forfeit) so its green sibling proceeds. Inspect .ready-result.json transitionFailure",
  'ready-unattributed': 'Ready was exhausted without a typed red-check or transition cause (base conflict, missing ready result); the arm was retired as an invalid challenge so its green sibling proceeds. Inspect the ready attention file',
  'review-malformed-response': 'the reviewer emitted a malformed response and Ready kept refusing to launch; the arm was retired (forfeit) so its green sibling proceeds. Inspect the review-result.json failureCategory on the closed PR',
  'review-not-ready': 'the reviewer returned a genuine not_ready verdict with undismissed blockers and Ready kept refusing to launch; the arm was retired (forfeit) so its green sibling proceeds. Inspect the review-result.json blockers on the closed PR',
  'review-identity-mismatch': "the review artifact's reviewer identity disagreed with the arm's assignment (or execution evidence was contradicted); the arm was retired as an invalid challenge (no model forfeit) so its green sibling proceeds. Inspect the review-result.json intendedModel/executedModel on the closed PR",
  'review-unattributed': 'Ready was refused by the review gate but the reviewer identity could not be proven; the arm was retired as an invalid challenge (no model forfeit) so its green sibling proceeds. Inspect the review-result.json executionEvidence on the closed PR',
  'planning-artifact-invalid': 'the plan artifact failed structural validation after one repair turn. Inspect the recorded validationError; the model for the next attempt is Hokusai\'s decision',
  'review-no-output': 'the review model finished without emitting findings or a terminal verdict. Relaunch the review phase on a stronger reviewer',
  'coding-exited-without-result': 'the coding agent settled without recording a terminal result — either it exited, or a harness tool held the loop until the recovery controller settled it. Inspect the worktree before relaunching coding',
  'coding-stopped-incomplete': 'the coding model stopped without an accepted completion or blocked-completion note; the attributed record reaches Hokusai so routing can learn from it. Relaunch coding under the standard stage-failure-coding bucket',
  'github-rate-limited': 'the GitHub API rate-limit is exhausted; this is an external dependency fault, not a model/provider signal. The mill retries it with backoff; wait for the window to reset or top up CI minutes',
  'native-unclassified': 'unrecognised failure signature: the mill retries it with backoff and one fresh relaunch before escalating. Inspect the recorded detail if it escalates',
};

const DEFAULT_NEXT_ACTION = 'inspect the native provider error, then relaunch the phase';

export function nextActionFor(kind: string | null | undefined): string {
  const raw = (kind ?? '').trim();
  const base = raw.startsWith('planning-artifact-invalid') ? 'planning-artifact-invalid' : raw;
  return NEXT_ACTIONS[base] ?? NEXT_ACTIONS[canonicalFailureKind(raw)] ?? DEFAULT_NEXT_ACTION;
}

// ── Decision ────────────────────────────────────────────────────────────────

/** The bounded-retry bucket that owns a stage's default retry budget. */
export function retryBucketFor(stage: FailureStage): string {
  return stage === 'tend' ? 'tend-transient-recovery' : `stage-failure-${stage}`;
}

/**
 * Attempts the default retry path allows before escalating: two backoff
 * retries plus one fresh relaunch. Env-overridable per call site; kept here so
 * the shell and TS sides agree.
 */
export const DEFAULT_RETRY_ATTEMPTS = 3;

/**
 * HOK-3654: certification values that indicate a transient resolver / infra
 * failure, not a deterministic model refusal. A launch refusal carrying any of
 * these certifications is retried via `coding-launch-resolver`, regardless of
 * the reason field — a crashed resolver can report `reason=unknown-model` while
 * the model itself is perfectly launchable. This is the single source of truth;
 * the shell mirror list (formerly in `coding_launch_refusal_is_transient`) is
 * deleted and this set is used through the `failure_policy_decide` bridge.
 */
export const TRANSIENT_LAUNCH_REFUSAL_CERTIFICATIONS: ReadonlySet<string> = new Set([
  'missing-tsx',
  'missing-jq',
  'mktemp-failed',
  'resolver-failed',
  'malformed-json',
]);

/**
 * The one attribution rule (HOK-3255, extended HOK-3498): a failure is
 * charged to a model only when execution evidence proves which model
 * produced the failing output, and `classifyArmFault` names the failure kind
 * as model quality signal. The policy class (terminal / code-failure /
 * retryable) is not an input: a retryable `planning-artifact-invalid` with
 * direct evidence is as much the model's as a terminal one. Retry counts are
 * not an input either, so exhaustion cannot change attribution by
 * construction; absent evidence stays unattributed.
 */
function attributionFor(
  failureKind: string,
  detail: string | null | undefined,
  executionEvidence: ExecutionEvidence | null | undefined,
  exitEvidence: ArmFaultExitEvidence | null | undefined,
  fleetCause?: FailureEvidence['fleetCause'],
): FailureAttribution {
  if (!executionEvidence?.model.trim()) return 'unattributed';
  return isModelQualitySignal(classifyArmFault({
    failureKind,
    detail,
    exitEvidence,
    ...(fleetCause ? { fleetCause } : {})
  })) ? 'model' : 'unattributed';
}

/**
 * HOK-3746: the one place that turns (typed kind, job reason, exit evidence,
 * handoff reason, detail text) into a failure kind. `classifyFailure` and any
 * other reader of a stage result's raw fields (e.g.
 * `fleet-incident-correlation.ts`) must derive the kind through this
 * function rather than re-parsing stamp wording themselves.
 */
export function resolveFailureKind(
  stage: FailureStage,
  typedFailureKind: string | null | undefined,
  jobReason: string | null | undefined,
  exitEvidence: ArmFaultExitEvidence | null | undefined,
  handoffReason: string | null | undefined,
  detail: string | null | undefined,
): string {
  let failureKind = typedFailureKind?.trim() ? typedFailureKind.trim() : jobReason?.trim() || undefined;

  const handoffReasonDecides = handoffReason === BUDGET_EXHAUSTED_HANDOFF_REASON
    || (!!handoffReason && COMPLETION_PROTOCOL_HANDOFF_REASONS.has(handoffReason));
  if (!failureKind && !handoffReasonDecides && exitEvidence) {
    // HOK-3517: the one settle reason the monitor already distinguishes by
    // name (a Codex retirement chooser), carried on the same typed fact —
    // never re-derived from the generic display text.
    failureKind = exitEvidence.reason === 'codex-model-retirement'
      ? 'codex-model-retirement'
      : exitEvidence.ownTurnEnded
        ? (OWN_TURN_ENDED_KIND[stage] ?? 'coding-exited-without-result')
        : 'coding-exited-without-result';
  }

  return failureKind || detectFailureKind(detail, handoffReason);
}

/**
 * HOK-3654: classify a launch refusal's (reason, certification) pair.
 * Shorthand for `classifyFailure({ stage, launchRefusal: { reason, certification } })`.
 */
export function classifyLaunchRefusal(
  reason: string | null | undefined,
  certification: string | null | undefined,
  stage: FailureStage = 'coding',
): FailureDecision {
  return classifyFailure({ stage, launchRefusal: { reason, certification } });
}

/**
 * Decide what to do with one failure. Total: never throws, and anything not
 * explicitly allowlisted or recognised as a code failure is retryable.
 */
export function classifyFailure(evidence: FailureEvidence): FailureDecision {
  const job = evidence.job ?? null;
  const jobExcerpt = job?.excerpt?.trim() ? `\n${job.excerpt}` : '';
  const detail = `${evidence.detail ?? ''}${jobExcerpt}`;

  // HOK-3746: derive kind from typed exit evidence when available, before regex parsing
  const failureKind = resolveFailureKind(
    evidence.stage,
    evidence.failureKind,
    job?.reason,
    evidence.exitEvidence,
    evidence.handoffReason,
    detail,
  );
  const challengeArm = evidence.challengeArm === true;

  // HOK-3654: launch refusals are classified by their (reason, certification)
  // pair. Certification takes precedence: a transient cert (crashed resolver,
  // missing tool) retries via coding-launch-resolver even when the reason field
  // incidentally says unknown-model. A deterministic reason (the resolver
  // positively refused this model) retries via coding-launch-refused for reroute.
  // Empty / unknown pairs default to coding-launch-resolver (HOK-3176: retry).
  if (evidence.launchRefusal != null) {
    const cert = evidence.launchRefusal.certification ?? '';
    const reason = evidence.launchRefusal.reason ?? '';
    if (cert && TRANSIENT_LAUNCH_REFUSAL_CERTIFICATIONS.has(cert)) {
      return {
        class: 'retryable',
        failureKind: cert,
        retryBucket: 'coding-launch-resolver',
        rationale: `transient launch-refusal certification: ${cert}`,
        nextAction: nextActionFor(cert),
        attribution: 'unattributed',
      };
    }
    if (isDeterministicLaunchRefusal(reason)) {
      return {
        class: 'retryable',
        failureKind: reason,
        retryBucket: 'coding-launch-refused',
        rationale: `deterministic launch-refusal reason (reroute): ${reason}`,
        nextAction: nextActionFor(reason),
        attribution: 'unattributed',
      };
    }
    return {
      class: 'retryable',
      failureKind: reason || 'native-unclassified',
      retryBucket: 'coding-launch-resolver',
      rationale: 'empty or unknown launch-refusal reason: retry by default (HOK-3176)',
      nextAction: nextActionFor(reason || 'native-unclassified'),
      attribution: 'unattributed',
    };
  }

  // HOK-3492: a recorded cost-kind budget stop is the task's one spend limit
  // exhausted, not a per-stage timeout — retrying cannot change the ceiling.
  const taskBudgetCause = evidence.budgetExhausted?.kind === 'cost'
    ? terminalCauseFor('task-budget-exhausted', challengeArm)
    : undefined;
  const cause = taskBudgetCause ?? terminalCauseFor(failureKind, challengeArm);
  if (cause) {
    return {
      class: 'terminal',
      failureKind,
      cause,
      rationale: taskBudgetCause
        ? `recorded task spend budget exhausted (cost budget fact): ${taskBudgetCause.reason}`
        : `allowlisted terminal cause ${cause.code}: ${cause.reason}`,
      nextAction: taskBudgetCause ? nextActionFor('task-budget-exhausted') : nextActionFor(failureKind),
      attribution: attributionFor(failureKind, detail, evidence.executionEvidence, evidence.exitEvidence, evidence.fleetCause),
    };
  }

  const transient = firstMatchingLine(detail, TRANSIENT_OVERRIDES);
  if (!transient) {
    const ciDeterministic = evidence.ciCategory === 'deterministic-local';
    const codeKind = CODE_FAILURE_KINDS.has(canonicalFailureKind(failureKind));
    const signature = (!evidence.failureKind?.trim() || codeKind)
      ? firstMatchingLine(detail, CODE_FAILURE_SIGNATURES)
      : undefined;
    if (ciDeterministic || signature || (codeKind && evidence.ciCategory !== 'transient-infra')) {
      return {
        class: 'code-failure',
        failureKind,
        codeFailureExcerpt: excerpt(detail),
        rationale: signature
          ? `recognised code-failure signature: ${signature}`
          : ciDeterministic
            ? 'CI classified the failure as locally replayable'
            : `${failureKind} is a recognised code failure`,
        nextAction: 'remediate the failing change from the recorded excerpt, then push a new head',
        attribution: attributionFor(failureKind, detail, evidence.executionEvidence, evidence.exitEvidence, evidence.fleetCause),
      };
    }
  }

  return {
    class: 'retryable',
    failureKind,
    retryBucket: retryBucketFor(evidence.stage),
    rationale: transient
      ? `transient signature overrides: ${transient}`
      : failureKind === 'native-unclassified'
        ? 'unrecognised failure: retry by default (HOK-3176)'
        : `${failureKind} is not on the terminal allowlist: retry by default (HOK-3176)`,
    nextAction: nextActionFor(failureKind),
    attribution: attributionFor(failureKind, detail, evidence.executionEvidence, evidence.exitEvidence, evidence.fleetCause),
  };
}

/** Minimal projection shape the shared eval-escalation predicate reads. */
export interface EvalEscalationProjection {
  evalFailed?: boolean | null;
  evalHardFailureRetryCount?: number | null;
}

/**
 * The single escalated-eval projection predicate (HOK-3255): the arm's
 * `evalFailed` projection is set and its `evalHardFailureRetryCount`
 * projection has reached the ceiling.
 *
 * This is a GATE STATUS — "pair blocked, escalated, unattributed" — never a
 * resolution input: retry-count exhaustion is infrastructure evidence and
 * cannot establish that a model lost, so no pair-resolution or comparison
 * record may be decided from it. Consumers: `tend-challenge-gate.ts`
 * (gate reason) and the ready watchdog (needs-user detail).
 */
export function isEscalatedEvalFailure(
  task: EvalEscalationProjection | null | undefined,
  retryMax: number,
): boolean {
  return Boolean(task?.evalFailed && (task.evalHardFailureRetryCount ?? 0) >= retryMax);
}
