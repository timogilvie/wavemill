/**
 * One review-gate remediation decision (HOK-2890): collapse the remediation
 * disposition onto one typed decision function and the shared failure-policy /
 * agent-delivery primitives.
 *
 * The categorical switch is the translation layer per plan D1: typed
 * review-gate findings → FailureClass. The disposition module itself does not
 * add a new terminal cause (that stays in failure-policy's TERMINAL_ALLOWLIST)
 * — it only decides which existing branch of the shared policy a typed
 * review-gate finding belongs to.
 *
 * Remediable scope violations, verification failures and undismissed review
 * blockers (HOK-3547) → code-failure → the bounded stage-failure route back to
 * coding.
 * Transient infra / malformed-response failures → retryable → bounded-retry
 * recovery (shared `stage-failure-review` bucket).
 * Terminal configuration errors → terminal → operator attention.
 *
 * When typed findings are not yet available (pre-D7a production shape), the
 * CLI (tools/review-gate-remediation-cli.ts) falls back to the same
 * failureCategory / verdict signals review_result_infra_failure uses, so the
 * module never pretends an un-typed failing verdict is retryable.
 */

import type { FailureClass } from './failure-policy.ts';
import { isScopeGuardFinding, REVIEW_SCOPE_VIOLATION_CATEGORY } from './review-scope-guard.ts';
import {
  reconcileReviewBlockers,
  reviewEffectiveBlockerCount,
  type ReviewBlockerObligation,
  type DismissedReviewBlocker,
} from './stage-result.ts';

export type ReviewGateFindingCategory =
  | typeof REVIEW_SCOPE_VIOLATION_CATEGORY
  | 'verification-failed'
  | 'review-blocking'
  | 'review-infra'
  | 'review-malformed'
  | 'config-error';

export interface ReviewGateFinding {
  category: ReviewGateFindingCategory;
  offendingPath?: string;
  message: string;
}

export interface ReviewGateEvidence {
  stage: 'review' | 'pre-pr-verification';
  stateDir: string;
  headSha: string;
  reviewerModel?: string;
  verdict?: string;
  findings: ReviewGateFinding[];
  artifact: { kind: 'review-result' | 'pre-pr-gate'; identity: string };
}

export interface AgentRemediationPayload {
  /** The finding that triggered this delivery. */
  finding: ReviewGateFinding;
}

export interface ReviewGateRemediationDecision {
  disposition: FailureClass;
  deliverTo: 'agent' | 'operator' | 'infra-recovery';
  deliveryPayload?: AgentRemediationPayload;
}

/**
 * Decide the remediation disposition for a review-gate refusal from typed findings.
 *
 * The disposition drives:
 * - `code-failure` → deliver remediation finding and suggestions to the agent
 * - `retryable` → infra recovery relaunch (temporary failure)
 * - `terminal` → operator attention (configuration error or policy limit)
 *
 * An empty findings[] is a programming error — callers that lack typed
 * findings must route through the CLI's artifact-signal fallback instead.
 */
export function decideReviewGateRemediation(
  evidence: ReviewGateEvidence,
): ReviewGateRemediationDecision {
  if (evidence.findings.length === 0) {
    throw new Error(
      'decideReviewGateRemediation requires at least one typed finding; callers without typed findings must use the artifact-signal fallback',
    );
  }

  const agentFinding = evidence.findings.find(
    (f) => isScopeGuardFinding(f) || f.category === 'verification-failed',
  );
  if (agentFinding) {
    return {
      disposition: 'code-failure',
      deliverTo: 'agent',
      deliveryPayload: { finding: agentFinding },
    };
  }

  if (evidence.findings.some((f) => f.category === 'config-error')) {
    return {
      disposition: 'terminal',
      deliverTo: 'operator',
    };
  }

  if (
    evidence.findings.some(
      (f) => f.category === 'review-infra' || f.category === 'review-malformed',
    )
  ) {
    return {
      disposition: 'retryable',
      deliverTo: 'infra-recovery',
    };
  }

  // HOK-3547: undismissed review blockers are code or test findings the coder
  // can fix — never a configuration verdict for the operator.
  const blockingFinding = evidence.findings.find((f) => f.category === 'review-blocking');
  if (blockingFinding) {
    return {
      disposition: 'code-failure',
      deliverTo: 'agent',
      deliveryPayload: { finding: blockingFinding },
    };
  }

  return {
    disposition: 'terminal',
    deliverTo: 'operator',
  };
}

/**
 * Shape of the subset of `.review-result.json` the artifact-signal fallback
 * reads. The review artifact may unwrap one level — see
 * review_result_failure_category in wavemill-monitor.sh for the same shape.
 */
interface ReviewSignalFields {
  failureCategory?: string;
  verdict?: string;
  reviewToolError?: string;
  findings?: unknown;
  blockerCount?: number;
  blockingIssues?: number;
  blockingCount?: number;
  dismissedBlockers?: DismissedReviewBlocker[];
}

export interface ReviewArtifactSignals extends ReviewSignalFields {
  artifacts?: ReviewSignalFields & {
    type?: string;
    priorBlockers?: ReviewBlockerObligation[];
    blockerResolutions?: unknown[];
    review?: ReviewSignalFields;
  };
}

function isReviewGateFinding(value: unknown): value is ReviewGateFinding {
  if (!value || typeof value !== 'object') return false;
  const finding = value as Record<string, unknown>;
  return typeof finding.category === 'string' && finding.category !== ''
    && typeof finding.message === 'string' && finding.message !== '';
}

/**
 * Typed findings recorded in a review result, wherever the writer put them:
 * top level, the review artifacts (the reviewer records them through
 * `stage-result-cli.ts update --artifacts`, HOK-3545), or a nested
 * `artifacts.review`. Entries without a category and message are dropped.
 */
export function reviewResultFindings(review: ReviewArtifactSignals): ReviewGateFinding[] {
  const artifacts = review.artifacts ?? {};
  const sources = [review.findings, artifacts.findings, artifacts.review?.findings];
  const seen = new Set<string>();
  const findings: ReviewGateFinding[] = [];
  for (const source of sources) {
    if (!Array.isArray(source)) continue;
    for (const entry of source) {
      if (!isReviewGateFinding(entry)) continue;
      const key = JSON.stringify([entry.category, entry.offendingPath ?? '', entry.message]);
      if (seen.has(key)) continue;
      seen.add(key);
      findings.push(entry);
    }
  }
  return findings;
}

/**
 * The scope-guard findings a review result recorded for the head it reviewed
 * (HOK-3694): the newest tool iteration at `reviewHeadSha`, else the typed
 * artifact findings. The category decision is `isScopeGuardFinding`; the
 * monitor asks for this through `review-gate-remediation-cli.ts scope-findings`.
 */
export function reviewResultScopeFindings(result: unknown): Record<string, unknown>[] {
  const record = (value: unknown): Record<string, unknown> | undefined =>
    value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
  const raw = record(record(result)?.artifacts) ?? {};
  const artifacts = raw.type === 'review' ? raw : (record(raw.review) ?? {});
  const head = typeof artifacts.reviewHeadSha === 'string' ? artifacts.reviewHeadSha : '';
  const iterations = (Array.isArray(artifacts.reviewIterations) ? artifacts.reviewIterations : [])
    .map(record)
    .filter((entry): entry is Record<string, unknown> => entry?.source === 'tool' && entry.headSha === head)
    .sort((a, b) => Number(a.iteration) - Number(b.iteration));
  const atHead = iterations[iterations.length - 1]?.findings;
  const findings = [atHead, artifacts.findings, raw.findings].find((value) => value !== undefined && value !== null);
  return (Array.isArray(findings) ? findings : [])
    .map(record)
    .filter((entry): entry is Record<string, unknown> => entry !== undefined && isScopeGuardFinding(entry));
}

/**
 * The infra failureCategory set used by `review_result_infra_failure` in
 * wavemill-monitor.sh. Keep in sync with INFRA_REVIEW_FAILURE_CATEGORIES in
 * shared/lib/stage-result.ts.
 */
export const INFRA_REVIEW_FAILURE_CATEGORIES: ReadonlySet<string> = new Set([
  'native-runtime-unavailable',
  'native-review-prompt-missing',
  'review-scope-unverifiable',
  'review-scope-mismatch',
  'review-scope-empty',
  'native-context-window-exceeded',
  'provider-credit-exhausted',
  'native-review-timeout',
  'native-review-malformed-response',
]);

/** The review fields of either artifact shape (top-level or nested `review`). */
function reviewSignalFields(review: ReviewArtifactSignals): ReviewSignalFields {
  const artifacts = review.artifacts ?? {};
  if (artifacts.type === 'review') return { ...review, ...artifacts };
  return { ...review, ...artifacts, ...(artifacts.review ?? {}) };
}

export function unwrapArtifactField(
  review: ReviewArtifactSignals,
  key: 'failureCategory' | 'verdict' | 'reviewToolError',
): string {
  return (reviewSignalFields(review)[key] ?? '') as string;
}

/**
 * HOK-3547: the review is refused for something the coder can fix — an
 * undismissed blocker on a `not_ready` verdict, or a blocker an earlier
 * verdict listed that this one did not account for. Whether the reviewer
 * wrote typed findings does not matter.
 */
export function reviewHasActionableBlockers(review: ReviewArtifactSignals): boolean {
  const fields = reviewSignalFields(review);
  const artifacts = review.artifacts ?? {};
  const prior = artifacts.priorBlockers;
  if (Array.isArray(prior) && prior.length > 0
    && !reconcileReviewBlockers(prior, artifacts.blockerResolutions).ok) {
    return true;
  }
  if (fields.verdict !== 'not_ready') return false;
  const effective = reviewEffectiveBlockerCount({
    blockerCount: fields.blockerCount ?? fields.blockingIssues ?? fields.blockingCount,
    dismissedBlockers: fields.dismissedBlockers,
  });
  return typeof effective === 'number' && effective > 0;
}

/**
 * Disposition for review artifacts without typed findings. Infra failures →
 * `retryable` (mirrors `review_result_infra_failure` in wavemill-monitor.sh);
 * a refusal over code/test blockers with no failure category → `code-failure`
 * (HOK-3547); any other refusing verdict (a policy or configuration category,
 * or no blockers at all) → `terminal`.
 */
export function dispositionFromReviewArtifactSignals(
  review: ReviewArtifactSignals,
): 'terminal' | 'retryable' | 'code-failure' {
  const failureCategory = unwrapArtifactField(review, 'failureCategory');
  const verdict = unwrapArtifactField(review, 'verdict');
  const reviewToolError = unwrapArtifactField(review, 'reviewToolError');

  if (INFRA_REVIEW_FAILURE_CATEGORIES.has(failureCategory)) {
    return 'retryable';
  }
  // HOK-3247: a routed reviewer that cannot run is retryable infra; the
  // challenge-pinned shape (verdict not_ready) is a harness fault instead.
  if (failureCategory === 'review-model-unlaunchable' && verdict !== 'not_ready') {
    return 'retryable';
  }
  if (verdict === 'error' && reviewToolError.length > 0) {
    return 'retryable';
  }
  if (failureCategory === '' && reviewHasActionableBlockers(review)) {
    return 'code-failure';
  }
  return 'terminal';
}

