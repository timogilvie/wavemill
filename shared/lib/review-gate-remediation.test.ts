/**
 * Tests for review-gate remediation disposition (HOK-2890).
 *
 * Fixtures are hand-authored to cover the categorical switch and the
 * artifact-signal fallback. Each test's `protects` comment names the specific
 * regression it would catch — the empty-findings fallback regression that
 * made the pre-HOK-2890 pre-Ready path silently misclassify failing verdicts
 * as retryable is covered by the artifact-signal tests below.
 */

import { test } from 'node:test';
import assert from 'node:assert';
import type {
  ReviewArtifactSignals,
  ReviewGateEvidence,
} from './review-gate-remediation.ts';
import {
  decideReviewGateRemediation,
  dispositionFromReviewArtifactSignals,
  reviewHasActionableBlockers,
  reviewResultFindings,
  reviewResultScopeFindings,
} from './review-gate-remediation.ts';
import { REVIEW_SCOPE_VIOLATION_CATEGORY } from './review-scope-guard.ts';

// protects: a caller invoking the categorical switch without typed findings
// previously silently returned retryable (reaching the shell CLI with a wrong
// disposition). The function now throws so the fallback must be used.
test('review-gate remediation: empty findings throws (callers must use artifact-signal fallback)', () => {
  const evidence: ReviewGateEvidence = {
    stage: 'review',
    stateDir: '/tmp/test-state',
    headSha: 'abc1234',
    findings: [],
    artifact: { kind: 'review-result', identity: 'review-1' },
  };

  assert.throws(() => decideReviewGateRemediation(evidence), /at least one typed finding/);
});

// protects: a pre-HOK-2890 review artifact with no typed findings[] and a
// failing verdict (not_ready) with no infra category and no recorded blockers
// (HOK-3547 routes recorded blockers to code-failure) is a terminal disposition
// that the HOK-3360 escalation step pages (policy-terminal basis). The
// empty-findings fallback must preserve that — classifying as retryable would
// burn the stage-failure-review budget on a genuine agent fault.
test('review-gate artifact signals: failing verdict without infra category → terminal', () => {
  const artifact: ReviewArtifactSignals = {
    artifacts: {
      type: 'review',
      verdict: 'not_ready',
      failureCategory: '',
    },
  };
  assert.strictEqual(dispositionFromReviewArtifactSignals(artifact), 'terminal');
});

// protects: HOK-3247 — a routed reviewer that cannot run is retryable infra,
// which must still produce retryable even when typed findings are absent.
test('review-gate artifact signals: review-model-unlaunchable (non-not_ready) → retryable', () => {
  const artifact: ReviewArtifactSignals = {
    artifacts: {
      type: 'review',
      failureCategory: 'review-model-unlaunchable',
      verdict: 'error',
    },
  };
  assert.strictEqual(dispositionFromReviewArtifactSignals(artifact), 'retryable');
});

// protects: HOK-3247 — a review-model-unlaunchable with verdict=not_ready is
// a challenge-pinned harness-fault, not retryable infra.
test('review-gate artifact signals: review-model-unlaunchable with not_ready → terminal', () => {
  const artifact: ReviewArtifactSignals = {
    artifacts: {
      type: 'review',
      failureCategory: 'review-model-unlaunchable',
      verdict: 'not_ready',
    },
  };
  assert.strictEqual(dispositionFromReviewArtifactSignals(artifact), 'terminal');
});

// protects: review_result_infra_failure parity — each infra category must
// map to retryable.
test('review-gate artifact signals: each infra category → retryable', () => {
  const infraCategories = [
    'native-runtime-unavailable',
    'native-review-prompt-missing',
    'review-scope-unverifiable',
    'review-scope-mismatch',
    'review-scope-empty',
    'native-context-window-exceeded',
    'provider-credit-exhausted',
    'native-review-timeout',
    'native-review-malformed-response',
  ];
  for (const cat of infraCategories) {
    const artifact: ReviewArtifactSignals = {
      artifacts: { type: 'review', failureCategory: cat, verdict: 'error' },
    };
    assert.strictEqual(
      dispositionFromReviewArtifactSignals(artifact),
      'retryable',
      `category ${cat} must be retryable`,
    );
  }
});

// protects: artifact shape unwrapping — review artifacts stored at
// .artifacts.review.* must be read the same way as .artifacts.* with type=review.
test('review-gate artifact signals: unwrapped artifacts.review shape', () => {
  const artifact: ReviewArtifactSignals = {
    artifacts: {
      review: {
        failureCategory: 'provider-credit-exhausted',
        verdict: 'error',
      },
    },
  };
  assert.strictEqual(dispositionFromReviewArtifactSignals(artifact), 'retryable');
});

// protects: error-with-tool-error signal is retryable (tool crashed, not a
// change-fault).
test('review-gate artifact signals: verdict=error + reviewToolError → retryable', () => {
  const artifact: ReviewArtifactSignals = {
    verdict: 'error',
    reviewToolError: 'ENOENT: tool not found',
  };
  assert.strictEqual(dispositionFromReviewArtifactSignals(artifact), 'retryable');
});

test('review-gate remediation: scope violation → code-failure delivers the typed finding to the agent', () => {
  const evidence: ReviewGateEvidence = {
    stage: 'review',
    stateDir: '/tmp/test-state',
    headSha: 'abc1234',
    reviewerModel: 'claude-opus-4-7-20250514',
    verdict: 'changes-requested',
    findings: [
      {
        category: 'scope-violation',
        offendingPath: 'src/other-module.ts',
        message: 'File is outside the declared feature scope',
      },
    ],
    artifact: { kind: 'review-result', identity: 'review-1' },
  };

  const decision = decideReviewGateRemediation(evidence);

  assert.strictEqual(decision.disposition, 'code-failure');
  assert.strictEqual(decision.deliverTo, 'agent');
  assert(decision.deliveryPayload);
  assert.strictEqual(decision.deliveryPayload.finding.category, 'scope-violation');
  assert.strictEqual(
    decision.deliveryPayload.finding.offendingPath,
    'src/other-module.ts',
  );
});

test('review-gate remediation: infra failure → retryable', () => {
  const evidence: ReviewGateEvidence = {
    stage: 'review',
    stateDir: '/tmp/test-state',
    headSha: 'abc1234',
    verdict: 'error',
    findings: [
      {
        category: 'review-infra',
        message: 'Review service timed out',
      },
    ],
    artifact: { kind: 'review-result', identity: 'review-1' },
  };

  const decision = decideReviewGateRemediation(evidence);

  assert.strictEqual(decision.disposition, 'retryable');
  assert.strictEqual(decision.deliverTo, 'infra-recovery');
});

test('review-gate remediation: config error → terminal', () => {
  const evidence: ReviewGateEvidence = {
    stage: 'pre-pr-verification',
    stateDir: '/tmp/test-state',
    headSha: 'abc1234',
    findings: [
      {
        category: 'config-error',
        message: 'Feature directory cannot be resolved from branch',
      },
    ],
    artifact: { kind: 'pre-pr-gate', identity: 'gate-1' },
  };

  const decision = decideReviewGateRemediation(evidence);

  assert.strictEqual(decision.disposition, 'terminal');
  assert.strictEqual(decision.deliverTo, 'operator');
});


// protects (HOK-3545): a reviewer records its scope refusal as a typed finding
// inside the review artifacts; the disposition must see it and route the task
// to coding instead of parking it as an untyped failing verdict.
test('review-gate findings: artifact-recorded scope-violation routes to code-failure', () => {
  const review: ReviewArtifactSignals = {
    artifacts: {
      type: 'review',
      verdict: 'not_ready',
      findings: [
        { category: 'scope-violation', offendingPath: 'docs/workflow-definitions.md', message: 'the new workflow needs a row' },
        { category: 'scope-violation', offendingPath: 'docs/workflow-definitions.md', message: 'the new workflow needs a row' },
        { message: 'no category' },
      ],
    },
  };
  const findings = reviewResultFindings(review);
  assert.deepStrictEqual(findings, [
    { category: 'scope-violation', offendingPath: 'docs/workflow-definitions.md', message: 'the new workflow needs a row' },
  ]);
  const decision = decideReviewGateRemediation({
    stage: 'review',
    stateDir: '/tmp/x',
    headSha: 'abc',
    verdict: 'not_ready',
    findings,
    artifact: { kind: 'review-result', identity: 'x' },
  });
  assert.strictEqual(decision.disposition, 'code-failure');
});

test('review-gate findings: top-level and nested artifacts.review findings are read too', () => {
  const finding = { category: 'verification-failed' as const, message: 'tests fail' };
  assert.deepStrictEqual(reviewResultFindings({ findings: [finding] }), [finding]);
  assert.deepStrictEqual(reviewResultFindings({ artifacts: { review: { findings: [finding] } } }), [finding]);
  assert.deepStrictEqual(reviewResultFindings({ artifacts: { findings: 'not-a-list' } }), []);
});

// ── HOK-3547: fixable blockers go back to coding, not to the operator ──

// protects: the HOK-3537/HOK-3526 incident shape — not_ready with one blocker
// and no typed findings[] was parked as terminal ("Configuration or policy
// review required") instead of going back for a fix.
test('HOK-3547: not_ready with a counted blocker and no typed findings → code-failure', () => {
  const artifact: ReviewArtifactSignals = {
    artifacts: { type: 'review', verdict: 'not_ready', exitCode: 1, iterations: 2, blockerCount: 1 } as ReviewArtifactSignals['artifacts'],
  };
  assert.strictEqual(reviewHasActionableBlockers(artifact), true);
  assert.strictEqual(dispositionFromReviewArtifactSignals(artifact), 'code-failure');
});

test('HOK-3547: nested artifacts.review shape with blockingCount → code-failure', () => {
  const artifact = {
    artifacts: { review: { verdict: 'not_ready', blockingCount: 2 } },
  } as ReviewArtifactSignals;
  assert.strictEqual(dispositionFromReviewArtifactSignals(artifact), 'code-failure');
});

// protects: explicit infra/policy categories keep their precedence over blockers.
test('HOK-3547: infra and policy categories keep precedence over counted blockers', () => {
  const infra = {
    artifacts: { type: 'review', verdict: 'not_ready', blockerCount: 1, failureCategory: 'native-review-timeout' },
  } as ReviewArtifactSignals;
  assert.strictEqual(dispositionFromReviewArtifactSignals(infra), 'retryable');
  const pinned = {
    artifacts: { type: 'review', verdict: 'not_ready', blockerCount: 1, failureCategory: 'review-model-unlaunchable' },
  } as ReviewArtifactSignals;
  assert.strictEqual(dispositionFromReviewArtifactSignals(pinned), 'terminal');
});

// protects: a blocker the reviewer validly dismissed is not actionable; an
// invalid (blank) dismissal leaves it actionable.
test('HOK-3547: dismissals are honoured only with a justification', () => {
  const dismissed = {
    artifacts: {
      type: 'review', verdict: 'not_ready', blockerCount: 1,
      dismissedBlockers: [{ description: 'stale base', justification: 'diff base was stale; PR diff is clean' }],
    },
  } as ReviewArtifactSignals;
  assert.strictEqual(reviewHasActionableBlockers(dismissed), false);
  const blank = {
    artifacts: {
      type: 'review', verdict: 'not_ready', blockerCount: 1,
      dismissedBlockers: [{ description: 'stale base', justification: '  ' }],
    },
  } as ReviewArtifactSignals;
  assert.strictEqual(dispositionFromReviewArtifactSignals(blank), 'code-failure');
});

// protects: a re-review that returns ready without accounting for the prior
// verdict's blocker goes back for a fix rather than parking or passing.
test('HOK-3547: ready verdict with unaccounted prior blockers → code-failure', () => {
  const priorBlockers = [{ id: 'rb-aaaaaaaaaaaa', description: 'journey never reaps the primary row' }];
  const unaccounted = {
    artifacts: { type: 'review', verdict: 'ready', blockerCount: 0, priorBlockers },
  } as ReviewArtifactSignals;
  assert.strictEqual(dispositionFromReviewArtifactSignals(unaccounted), 'code-failure');
  const accounted = {
    artifacts: {
      type: 'review', verdict: 'ready', blockerCount: 0, priorBlockers,
      blockerResolutions: [{ id: 'rb-aaaaaaaaaaaa', status: 'fixed', evidence: 'journey now reaps the row at line 175' }],
    },
  } as ReviewArtifactSignals;
  assert.strictEqual(reviewHasActionableBlockers(accounted), false);
});

test('HOK-3547: typed review-blocking finding → code-failure; config-error still wins', () => {
  const base = {
    stage: 'review' as const,
    stateDir: '/tmp/state',
    headSha: 'abc1234',
    artifact: { kind: 'review-result' as const, identity: 'review-1' },
  };
  const blocking = decideReviewGateRemediation({
    ...base,
    findings: [{ category: 'review-blocking', message: 'missing test for the reap path' }],
  });
  assert.strictEqual(blocking.disposition, 'code-failure');
  assert.strictEqual(blocking.deliverTo, 'agent');
  const config = decideReviewGateRemediation({
    ...base,
    findings: [
      { category: 'review-blocking', message: 'missing test' },
      { category: 'config-error', message: 'reviewer route invalid' },
    ],
  });
  assert.strictEqual(config.disposition, 'terminal');
});

// protects (HOK-3694): the monitor's scope-evidence decision uses the shared
// predicate on the newest tool iteration at the reviewed head.
test('reviewResultScopeFindings selects scope findings at the reviewed head', () => {
  const scope = { category: REVIEW_SCOPE_VIOLATION_CATEGORY, offendingPath: 'docs/x.md', message: 'refused' };
  const result = {
    artifacts: {
      type: 'review',
      reviewHeadSha: 'b'.repeat(40),
      findings: [{ category: 'review-blocking', message: 'typed fallback' }],
      reviewIterations: [
        { source: 'tool', headSha: 'a'.repeat(40), iteration: 3, findings: [scope] },
        { source: 'tool', headSha: 'b'.repeat(40), iteration: 1, findings: [scope] },
        { source: 'tool', headSha: 'b'.repeat(40), iteration: 2, findings: [{ category: 'logic', severity: 'blocker', description: 'not scope' }] },
      ],
    },
  };
  assert.deepStrictEqual(reviewResultScopeFindings(result), []);

  result.artifacts.reviewIterations.push({ source: 'tool', headSha: 'b'.repeat(40), iteration: 4, findings: [scope] });
  assert.deepStrictEqual(reviewResultScopeFindings(result), [scope]);

  const typedOnly = { artifacts: { review: { findings: [scope, { category: 'review-blocking', message: 'other' }] } } };
  assert.deepStrictEqual(reviewResultScopeFindings(typedOnly), [scope]);
  assert.deepStrictEqual(reviewResultScopeFindings(null), []);
});
