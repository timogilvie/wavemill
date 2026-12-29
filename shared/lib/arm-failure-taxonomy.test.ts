import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  BUDGET_FAULT_SHARE_THRESHOLDS,
  PROVIDER_DOMINATED_WAIT_SHARE,
  STALLED_REQUEST_WAIT_SHARE,
  classifyArmFault,
  deriveBudgetExhaustionFaultClass,
  isModelQualitySignal,
  parseAbortFailureKind,
  isInvalidChallengeAbort,
} from './arm-failure-taxonomy.ts';
import { canonicalFailureKind } from './failure-policy.ts';
import { parseBudgetExhaustedFact, type BudgetExhaustedFact } from './native-agent/budget-exhaustion.ts';
import { nativeStageTimeSplit } from './native-agent/stage-time-split.ts';
import { parseTranscriptJsonl } from './native-agent/transcript.ts';
import type { NativeStageTimeSplit } from './native-agent/stage-time-split.ts';

const fixturesDir = join(dirname(fileURLToPath(import.meta.url)), 'native-agent', 'fixtures', 'time-split');

test('classifies the incident failure kinds into the intended fault classes', () => {
  assert.equal(classifyArmFault({
    failureKind: 'context-window-exceeded',
    detail: "400 maximum context length is 131072 tokens; you requested about 131182",
  }), 'harness-fault');

  assert.equal(classifyArmFault({
    failureKind: 'context-exhausted',
    detail: 'context-exhausted: compacted native coding context to the floor',
  }), 'harness-fault');

  assert.equal(classifyArmFault({
    failureKind: 'tool-use-unsupported',
    detail: '404 No endpoints found that support tool use',
  }), 'selection-fault');

  assert.equal(classifyArmFault({
    failureKind: 'native-provider-error',
    detail: 'Stream ended without finish_reason',
  }), 'model-fault');

  assert.equal(classifyArmFault({
    failureKind: 'empty-model-turn',
    detail: 'empty-model-turn: model returned reasoning-only turns',
  }), 'harness-fault');
});

test('classifies provider and ambiguous failures conservatively', () => {
  assert.equal(classifyArmFault({ failureKind: 'codex-model-retirement' }), 'harness-fault');
  assert.equal(classifyArmFault({ failureKind: 'provider-rate-limited' }), 'provider-fault');
  assert.equal(classifyArmFault({ failureKind: 'provider-quota-exhausted' }), 'provider-fault');
  assert.equal(classifyArmFault({ failureKind: 'provider-transient-error' }), 'provider-fault');
  assert.equal(classifyArmFault({ failureKind: 'provider-credit-exhausted' }), 'harness-fault');
  assert.equal(classifyArmFault({ failureKind: 'provider-config-error' }), 'harness-fault');
  assert.equal(classifyArmFault({ failureKind: 'openrouter-credits-exhausted' }), 'harness-fault');
  assert.equal(classifyArmFault({ failureKind: 'native-provider-error', detail: '502 Bad Gateway' }), 'provider-fault');
  assert.equal(classifyArmFault({ failureKind: 'native-provider-error', detail: 'something else' }), 'unknown-fault');
  assert.equal(classifyArmFault({ failureKind: 'invalid-model-id' }), 'harness-fault');
});

test('classifies the HOK-2933 typed-handoff failure kinds', () => {
  // A completion-protocol violation is the model's fault: the provider
  // returned output, but the model never produced a valid completion artifact.
  // HOK-3358 renamed the kind from `native-completion-protocol` so the alias
  // chain classifies both spellings; `canonicalFailureKind` resolves the
  // legacy name to the new one before policy lookup.
  assert.equal(classifyArmFault({
    failureKind: 'completion-protocol',
    detail: 'model emitted apply_patch as assistant text with zero structured tool calls',
  }), 'model-fault');
  assert.equal(isModelQualitySignal(classifyArmFault({ failureKind: 'completion-protocol' })), true);
  // Legacy spelling parses but the classifier's switch only names the new
  // name — the alias chain (via `canonicalFailureKind`) carries the legacy
  // kind to its new one in every policy site.
  assert.equal(canonicalFailureKind('native-completion-protocol'), 'completion-protocol');

  // Unclassified failures must stay out of the quality corpus, even when the
  // detail contains strings the native-provider-error refinement would match.
  assert.equal(classifyArmFault({ failureKind: 'native-unclassified' }), 'unknown-fault');
  assert.equal(classifyArmFault({
    failureKind: 'native-unclassified',
    detail: 'some novel agent failure mentioning upstream',
  }), 'unknown-fault');
  assert.equal(isModelQualitySignal(classifyArmFault({ failureKind: 'native-unclassified' })), false);

  assert.equal(parseAbortFailureKind('terminal_stage_failure:completion-protocol'), 'completion-protocol');
  assert.equal(parseAbortFailureKind('terminal_launch_failure:native-unclassified'), 'native-unclassified');
});

test('parses abort failure kinds and quality eligibility', () => {
  assert.equal(parseAbortFailureKind('terminal_stage_failure:tool-use-unsupported'), 'tool-use-unsupported');
  assert.equal(parseAbortFailureKind('terminal_stage_failure:empty-model-turn'), 'empty-model-turn');
  assert.equal(parseAbortFailureKind('terminal_stage_failure:context-exhausted'), 'context-exhausted');
  assert.equal(parseAbortFailureKind('terminal_launch_failure:context-window-exceeded'), 'context-window-exceeded');
  assert.equal(parseAbortFailureKind('varied_model_unresolvable'), 'varied_model_unresolvable');
  assert.equal(parseAbortFailureKind('other'), null);

  // HOK-2885: the transient-retry exhaustion reason must classify as a
  // provider fault instead of degrading to unknown-fault.
  assert.equal(parseAbortFailureKind('retry_exhausted:provider-transient-error'), 'provider-transient-error');
  assert.equal(
    classifyArmFault({ failureKind: parseAbortFailureKind('retry_exhausted:provider-transient-error') }),
    'provider-fault',
  );

  assert.equal(isModelQualitySignal('model-fault'), true);
  assert.equal(isModelQualitySignal('provider-fault'), true);
  assert.equal(isModelQualitySignal('harness-fault'), false);
  assert.equal(isModelQualitySignal('selection-fault'), false);
  assert.equal(isModelQualitySignal('unknown-fault'), false);
});

test('classifies typed native stage-failure kinds (HOK-3064)', () => {
  // HOK-3362: a native stage timeout's class is derived from its
  // budgetExhausted fact. Without one (historical rows) it stays unattributed,
  // so neither spelling feeds quality signal on no evidence.
  assert.equal(classifyArmFault({ failureKind: 'native-stage-timeout' }), 'unknown-fault');
  assert.equal(classifyArmFault({ failureKind: 'native-review-timeout' }), 'unknown-fault');
  assert.equal(isModelQualitySignal(classifyArmFault({ failureKind: 'native-stage-timeout' })), false);

  // Policy denials and explicit cancellations are our own choice — never model
  // or provider quality evidence.
  assert.equal(classifyArmFault({ failureKind: 'policy-denied' }), 'harness-fault');
  assert.equal(classifyArmFault({ failureKind: 'cancelled' }), 'harness-fault');
  assert.equal(isModelQualitySignal(classifyArmFault({ failureKind: 'policy-denied' })), false);
  assert.equal(isModelQualitySignal(classifyArmFault({ failureKind: 'cancelled' })), false);
});

test('parses the typed and legacy review-timeout exhaustion reasons (HOK-3064)', () => {
  assert.equal(parseAbortFailureKind('retry_exhausted:native-review-timeout'), 'native-review-timeout');
  // Legacy literal recorded before the typed exhaustion reason existed.
  assert.equal(parseAbortFailureKind('review_timeout_exhausted'), 'native-review-timeout');
  // HOK-3362: historical rows carry no budget fact, so they stay unattributed.
  assert.equal(
    classifyArmFault({ failureKind: parseAbortFailureKind('retry_exhausted:native-review-timeout') }),
    'unknown-fault',
  );
  assert.equal(
    classifyArmFault({ failureKind: parseAbortFailureKind('review_timeout_exhausted') }),
    'unknown-fault',
  );
});

test('classifies the HOK-3129 recurring native arm-failure kinds', () => {
  // These shapes are model-attributable: the provider delivered output but
  // the model failed to produce usable content. They used to default into
  // native-unclassified before HOK-3129 made them typed. (`planning-turn-limit`
  // collapsed into the one budget kind in HOK-3362; see the derivation tests.)
  assert.equal(classifyArmFault({ failureKind: 'planning-artifact-invalid' }), 'model-fault');
  assert.equal(classifyArmFault({ failureKind: 'review-no-output' }), 'model-fault');
  assert.equal(classifyArmFault({ failureKind: 'coding-exited-without-result' }), 'model-fault');
  for (const kind of [
    'planning-artifact-invalid',
    'review-no-output',
    'coding-exited-without-result',
  ]) {
    assert.equal(
      isModelQualitySignal(classifyArmFault({ failureKind: kind })),
      true,
      `expected ${kind} to be a model quality signal`,
    );
  }

  // The shell classifier emits a suffixed `planning-artifact-invalid:<reason>`
  // string so selection-health can attribute the structural reason without
  // enumerating every variant in the taxonomy.
  assert.equal(classifyArmFault({ failureKind: 'planning-artifact-invalid:missing_title' }), 'model-fault');
  assert.equal(classifyArmFault({ failureKind: 'planning-artifact-invalid:missing_release_readiness_env_changes' }), 'model-fault');

  // Parsed from the typical terminal_stage_failure prefix (post-HOK-3064).
  assert.equal(parseAbortFailureKind('terminal_stage_failure:planning-turn-limit'), 'planning-turn-limit');
  assert.equal(parseAbortFailureKind('terminal_stage_failure:review-no-output'), 'review-no-output');
  assert.equal(parseAbortFailureKind('terminal_stage_failure:planning-artifact-invalid:missing_title'), 'planning-artifact-invalid:missing_title');
});

test('HOK-3382: a settled-without-result attempt with harness-hold evidence is the harness fault', () => {
  const exitEvidence = {
    reason: 'harness-hung',
    stage: 'coding',
    harnessHold: { toolName: 'run_tests', toolCallId: 'call-1', startedAt: '2026-11-15T00:00:00.000Z' },
  };
  const faultClass = classifyArmFault({ failureKind: 'coding-exited-without-result', exitEvidence });
  assert.equal(faultClass, 'harness-fault');
  assert.equal(isModelQualitySignal(faultClass), false);

  // Regression pin: no evidence keeps the historical model-fault attribution.
  assert.equal(classifyArmFault({ failureKind: 'coding-exited-without-result' }), 'model-fault');
  assert.equal(
    classifyArmFault({ failureKind: 'coding-exited-without-result', exitEvidence: { reason: 'agent-stalled' } }),
    'model-fault',
  );
  // A malformed hold is not proof: never trust a partial record.
  assert.equal(
    classifyArmFault({
      failureKind: 'coding-exited-without-result',
      exitEvidence: { harnessHold: { toolName: 'run_tests' } },
    }),
    'model-fault',
  );
});

test('HOK-3747: an operator-quit exit is the harness fault, never model, regardless of other exitEvidence fields', () => {
  const faultClass = classifyArmFault({
    failureKind: 'coding-exited-without-result',
    exitEvidence: { reason: 'operator-quit', sessionStarted: true, ownTurnEnded: false },
  });
  assert.equal(faultClass, 'harness-fault');
  assert.equal(isModelQualitySignal(faultClass), false);

  // sessionStarted/ownTurnEnded/harnessHold being present or absent must not
  // change the verdict: the quit sentinel alone decides it.
  assert.equal(
    classifyArmFault({ failureKind: 'coding-exited-without-result', exitEvidence: { reason: 'operator-quit' } }),
    'harness-fault',
  );
  assert.equal(
    classifyArmFault({
      failureKind: 'coding-exited-without-result',
      exitEvidence: { reason: 'operator-quit', sessionStarted: false, ownTurnEnded: true },
    }),
    'harness-fault',
  );

  // Regression pin: a different reason still keeps the historical model-fault
  // attribution when no other evidence excuses it.
  assert.equal(
    classifyArmFault({ failureKind: 'coding-exited-without-result', exitEvidence: { reason: 'agent-stalled' } }),
    'model-fault',
  );
});

test('HOK-3531: coding-stopped-incomplete is unconditionally a model fault', () => {
  // The stamp has screened harness-hung out of this kind, so the taxonomy
  // does not need `exitEvidence.harnessHold` to answer.
  assert.equal(classifyArmFault({ failureKind: 'coding-stopped-incomplete' }), 'model-fault');
  assert.equal(
    classifyArmFault({
      failureKind: 'coding-stopped-incomplete',
      exitEvidence: {
        reason: 'agent-idle-after-launch',
        stage: 'coding',
        harnessHold: { toolName: 'run_tests', toolCallId: 'call-1', startedAt: '2026-11-28T15:44:00.000Z' },
      },
    }),
    'model-fault',
  );
});

test('classifies the sibling-stalled kind (HOK-3128 dirty-handoff removed by HOK-3602)', () => {
  // The mill lost track of a no-PR arm; never proof of model quality.
  assert.equal(parseAbortFailureKind('terminal_stage_failure:sibling-stalled'), 'sibling-stalled');
  assert.equal(classifyArmFault({ failureKind: 'sibling-stalled' }), 'harness-fault');
  assert.equal(isModelQualitySignal(classifyArmFault({ failureKind: 'sibling-stalled' })), false);
});

test('classifies the HOK-3154 review-gate refusal kinds and prefixes', () => {
  // A malformed-response and genuine not_ready that cannot pass the readiness
  // gate are model-attributable (the reviewer delivered output but the model
  // failed to produce a usable verdict), parallel to review-no-output.
  assert.equal(parseAbortFailureKind('terminal_stage_failure:review-malformed-response'), 'review-malformed-response');
  assert.equal(parseAbortFailureKind('terminal_stage_failure:review-not-ready'), 'review-not-ready');
  assert.equal(classifyArmFault({ failureKind: 'review-malformed-response' }), 'model-fault');
  assert.equal(classifyArmFault({ failureKind: 'review-not-ready' }), 'model-fault');
  assert.equal(isModelQualitySignal(classifyArmFault({ failureKind: 'review-malformed-response' })), true);
  assert.equal(isModelQualitySignal(classifyArmFault({ failureKind: 'review-not-ready' })), true);
  // These are terminal forfeits, not invalid-challenge voids.
  assert.equal(isInvalidChallengeAbort('terminal_stage_failure:review-malformed-response'), false);

  // Identity mismatch and missing attribution are harness/identity failures:
  // retire as invalid_challenge, no winner, never model signal.
  assert.equal(parseAbortFailureKind('invalid_challenge:review-identity-mismatch'), 'review-identity-mismatch');
  assert.equal(parseAbortFailureKind('invalid_challenge:review-unattributed'), 'review-unattributed');
  assert.equal(classifyArmFault({ failureKind: 'review-identity-mismatch' }), 'harness-fault');
  assert.equal(classifyArmFault({ failureKind: 'review-unattributed' }), 'harness-fault');
  assert.equal(isModelQualitySignal(classifyArmFault({ failureKind: 'review-identity-mismatch' })), false);
  assert.equal(isInvalidChallengeAbort('invalid_challenge:review-identity-mismatch'), true);
  assert.equal(isInvalidChallengeAbort(' invalid_challenge:review-unattributed '), true);
  // HOK-3358 normalizes every arm termination to `terminal_stage_failure:*`;
  // `isInvalidChallengeAbort` classifies by kind, not prefix, so the
  // normalized form must still void the pair (no winner).
  assert.equal(isInvalidChallengeAbort('terminal_stage_failure:review-identity-mismatch'), true);
  assert.equal(isInvalidChallengeAbort('terminal_stage_failure:review-unattributed'), true);
});

test('classifies the HOK-3147 ready-exhausted kinds and the invalid_challenge prefix', () => {
  // Real checks stayed red after remediation: model-attributable forfeit.
  assert.equal(parseAbortFailureKind('terminal_stage_failure:ready-exhausted'), 'ready-exhausted');
  assert.equal(classifyArmFault({ failureKind: 'ready-exhausted' }), 'model-fault');
  assert.equal(isModelQualitySignal(classifyArmFault({ failureKind: 'ready-exhausted' })), true);
  assert.equal(isInvalidChallengeAbort('terminal_stage_failure:ready-exhausted'), false);

  // Checks passed but a transition (route-stamp/identity) failed: invalid
  // challenge, never model signal.
  assert.equal(parseAbortFailureKind('invalid_challenge:ready-transition-failed'), 'ready-transition-failed');
  assert.equal(classifyArmFault({ failureKind: 'ready-transition-failed' }), 'harness-fault');
  assert.equal(isModelQualitySignal(classifyArmFault({ failureKind: 'ready-transition-failed' })), false);
  assert.equal(isInvalidChallengeAbort('invalid_challenge:ready-transition-failed'), true);
  // HOK-3358 normalized form must classify the same way.
  assert.equal(isInvalidChallengeAbort('terminal_stage_failure:ready-transition-failed'), true);

  // No typed cause (conflict / missing result): invalid challenge too.
  assert.equal(parseAbortFailureKind('invalid_challenge:ready-unattributed'), 'ready-unattributed');
  assert.equal(classifyArmFault({ failureKind: 'ready-unattributed' }), 'harness-fault');
  assert.equal(isInvalidChallengeAbort('  invalid_challenge:ready-unattributed '), true);
  assert.equal(isInvalidChallengeAbort('terminal_stage_failure:ready-unattributed'), true);

  assert.equal(isInvalidChallengeAbort(null), false);
  assert.equal(isInvalidChallengeAbort(undefined), false);
  assert.equal(isInvalidChallengeAbort('operator_abort'), false);
});

test('classifies the HOK-3156 route-drift kind as a harness fault', () => {
  // Route drift is produced by re-routing after sealing, never by the model:
  // the pair voids as an invalid challenge with no winner and no forfeit.
  assert.equal(parseAbortFailureKind('invalid_challenge:route-drift'), 'route-drift');
  assert.equal(classifyArmFault({ failureKind: 'route-drift' }), 'harness-fault');
  assert.equal(isModelQualitySignal(classifyArmFault({ failureKind: 'route-drift' })), false);
  assert.equal(isInvalidChallengeAbort('invalid_challenge:route-drift'), true);
  assert.equal(isInvalidChallengeAbort('terminal_stage_failure:route-drift'), true);
});

test('classifies the HOK-3156 multiple-varied-roles preflight collapse as a harness fault', () => {
  assert.equal(parseAbortFailureKind('invalid_challenge:multiple-varied-roles'), 'multiple-varied-roles');
  assert.equal(classifyArmFault({ failureKind: 'multiple-varied-roles' }), 'harness-fault');
  assert.equal(isModelQualitySignal(classifyArmFault({ failureKind: 'multiple-varied-roles' })), false);
  assert.equal(isInvalidChallengeAbort('invalid_challenge:multiple-varied-roles'), true);
  assert.equal(isInvalidChallengeAbort('terminal_stage_failure:multiple-varied-roles'), true);
});

// ── HOK-3362: one budget-exhaustion fault rule ─────────────────────────────

function budgetFact(
  kind: 'model_time' | 'turn' | 'tool_call' | 'token' | 'cost',
  progress: Partial<BudgetExhaustedFact['progress']>,
): BudgetExhaustedFact {
  const stopReason = ({
    model_time: 'model_time_limit',
    turn: 'turn_limit',
    tool_call: 'tool_call_limit',
    token: 'token_limit',
    cost: 'cost_limit',
  } as const)[kind];
  return {
    kind,
    stopReason,
    limit: 100,
    used: 100,
    progress: { turnsCompleted: 0, toolCallsExecuted: 0, wallClockMs: 1000, ...progress },
  };
}

function timeSplit(overrides: Partial<NativeStageTimeSplit> & { totalMs: number }): NativeStageTimeSplit {
  return {
    version: 'nativeStageTimeSplit/v1',
    modelMs: 0,
    providerWaitMs: 0,
    harnessToolMs: 0,
    unknownMs: 0,
    toolCalls: { paired: 0, unpaired: 0 },
    ...overrides,
  };
}

// protects: HOK-3380 — a wall-clock budget fact with no stream pointer being charged to the model by default
test('HOK-3329: turn-budget attempts still derive model-fault from progress; a wall-clock attempt with no split is now unknown', () => {
  const attempt1 = budgetFact('turn', { turnsCompleted: 200, toolCallsExecuted: 88, wallClockMs: 2_160_000, mutationFailures: 44 });
  const attempt3 = budgetFact('turn', { turnsCompleted: 200, toolCallsExecuted: 150, wallClockMs: 2_880_000 });
  for (const fact of [attempt1, attempt3]) {
    assert.equal(classifyArmFault({ failureKind: 'native-stage-timeout', budgetExhausted: fact }), 'model-fault');
  }

  // Deliberate behaviour change (HOK-3380, rule 5): a wall-clock stop with no
  // session-stream pointer can no longer tell harness tool time apart from
  // model time, so it is unknown rather than defaulting to model-fault.
  const attempt2NoSplit = budgetFact('model_time', {
    turnsCompleted: 145,
    toolCallsExecuted: 230,
    wallClockMs: 3_600_000,
    providerErrorRetries: 0,
    interruptedRequest: true,
  });
  assert.equal(classifyArmFault({ failureKind: 'native-stage-timeout', budgetExhausted: attempt2NoSplit }), 'unknown-fault');

  // The same fact, resolved against a harness-dominated split (the HOK-3374
  // shape), correctly becomes harness-fault instead of model-fault.
  const harnessDominated = timeSplit({ totalMs: 3_600_000, harnessToolMs: 3_000_000, modelMs: 600_000 });
  assert.equal(deriveBudgetExhaustionFaultClass(attempt2NoSplit, harnessDominated), 'harness-fault');
});

// protects: the derivation table drifting (provider-wait, harness-tool and progress rules)
test('deriveBudgetExhaustionFaultClass follows the documented table', () => {
  const rows: Array<[string, BudgetExhaustedFact | undefined, NativeStageTimeSplit | undefined, string]> = [
    ['rule 1: no fact (historical row)', undefined, undefined, 'unknown-fault'],
    [
      'rule 2: provider errors and most of the split spent in provider wait (not wall-clock-only)',
      budgetFact('turn', { turnsCompleted: 30, toolCallsExecuted: 40, providerErrorRetries: 2 }),
      timeSplit({ totalMs: 1000, providerWaitMs: 600, modelMs: 400 }),
      'provider-fault',
    ],
    [
      'rule 2 needs share, not just retries: a mostly-model split is the model not finishing',
      budgetFact('turn', { turnsCompleted: 30, toolCallsExecuted: 40, providerErrorRetries: 2 }),
      timeSplit({ totalMs: 1000, providerWaitMs: 100, modelMs: 900 }),
      'model-fault',
    ],
    [
      'rule 3: wall clock stuck on the first request',
      budgetFact('model_time', { turnsCompleted: 0, toolCallsExecuted: 0 }),
      timeSplit({ totalMs: 1000, providerWaitMs: 990, modelMs: 10 }),
      'provider-fault',
    ],
    [
      'rule 3 is wall-clock only',
      budgetFact('token', { turnsCompleted: 1, toolCallsExecuted: 0 }),
      timeSplit({ totalMs: 1000, providerWaitMs: 990, modelMs: 10 }),
      'unknown-fault',
    ],
    [
      'rule 4: wall-clock stop dominated by harness tool time (HOK-3374)',
      budgetFact('model_time', { turnsCompleted: 92, toolCallsExecuted: 116, providerErrorRetries: 0 }),
      timeSplit({ totalMs: 3_600_000, harnessToolMs: 3_167_438, modelMs: 431_537, unknownMs: 1025 }),
      'harness-fault',
    ],
    [
      'rule 5: wall clock with no split at all',
      budgetFact('model_time', { turnsCompleted: 50, toolCallsExecuted: 60 }),
      undefined,
      'unknown-fault',
    ],
    [
      'rule 5: wall clock whose split is mostly unknown',
      budgetFact('model_time', { turnsCompleted: 50, toolCallsExecuted: 60 }),
      timeSplit({ totalMs: 1000, harnessToolMs: 100, modelMs: 100, unknownMs: 800 }),
      'unknown-fault',
    ],
    [
      'rule 6: progress without provider or harness trouble (non-wall-clock, no split)',
      budgetFact('tool_call', { turnsCompleted: 12, toolCallsExecuted: 120 }),
      undefined,
      'model-fault',
    ],
    [
      'rule 6: wall-clock turn-churn with fast tools (model-dominated split) still model-fault',
      budgetFact('model_time', { turnsCompleted: 200, toolCallsExecuted: 200 }),
      timeSplit({ totalMs: 1000, modelMs: 900, harnessToolMs: 50, unknownMs: 50 }),
      'model-fault',
    ],
    [
      'rule 7: no progress, no provider or harness evidence',
      budgetFact('cost', { turnsCompleted: 0, toolCallsExecuted: 0 }),
      undefined,
      'unknown-fault',
    ],
  ];
  for (const [name, fact, split, expected] of rows) {
    assert.equal(deriveBudgetExhaustionFaultClass(fact, split), expected, name);
  }
  assert.equal(BUDGET_FAULT_SHARE_THRESHOLDS.providerDominatedWait, 0.5);
  assert.equal(BUDGET_FAULT_SHARE_THRESHOLDS.stalledRequestWait, 0.9);
  assert.equal(BUDGET_FAULT_SHARE_THRESHOLDS.harnessDominatedTool, 0.5);
  assert.equal(BUDGET_FAULT_SHARE_THRESHOLDS.unknownDominated, 0.5);
  assert.equal(PROVIDER_DOMINATED_WAIT_SHARE, 0.5);
  assert.equal(STALLED_REQUEST_WAIT_SHARE, 0.9);
});

// protects: classifyArmFault threading the split through to the one derivation
test('classifyArmFault passes the split through to deriveBudgetExhaustionFaultClass', () => {
  const fact = budgetFact('model_time', { turnsCompleted: 92, toolCallsExecuted: 116, providerErrorRetries: 0 });
  const split = timeSplit({ totalMs: 3_600_000, harnessToolMs: 3_167_438, modelMs: 431_537, unknownMs: 1025 });
  assert.equal(classifyArmFault({ failureKind: 'native-stage-timeout', budgetExhausted: fact, timeSplit: split }), 'harness-fault');
  assert.equal(classifyArmFault({ failureKind: 'native-stage-timeout', budgetExhausted: fact }), 'unknown-fault');
});

// protects: HOK-3374 — two lost coding attempts whose ~51 minutes of `run_tests` on an
// overloaded host were charged to the model instead of the harness
test('HOK-3374 replay: the attempt-2 handoff derives harness-fault from the real transcript', () => {
  const handoff = JSON.parse(
    readFileSync(join(fixturesDir, 'hok-3374-attempt-2.coding-failure-handoff.json'), 'utf8'),
  ) as { stopReason: string; mutationFailures: number };
  const events = parseTranscriptJsonl(readFileSync(join(fixturesDir, 'hok-3374-attempt-2.transcript.jsonl'), 'utf8'));
  const started = events.find((e) => e.type === 'session_started')!;
  const ended = [...events].reverse().find((e) => e.type === 'session_ended')!;
  const window = { fromMs: started.timestamp, toMs: ended.timestamp };
  const split = nativeStageTimeSplit(events, window);

  const fact = budgetFact('model_time', {
    turnsCompleted: 92,
    toolCallsExecuted: 116,
    mutationFailures: handoff.mutationFailures,
  });
  // The recorded handoff keeps the historical spelling; the fact is read
  // through the normalizer, which is what the fault rule sees (HOK-3382).
  assert.equal(handoff.stopReason, 'wall_clock_limit');
  assert.ok(split.harnessToolMs >= 50 * 60_000 && split.harnessToolMs <= 54 * 60_000, `harnessToolMs=${split.harnessToolMs}`);
  assert.equal(
    classifyArmFault({ failureKind: 'native-stage-timeout', budgetExhausted: fact, timeSplit: split }),
    'harness-fault',
  );
  assert.equal(deriveBudgetExhaustionFaultClass(fact, split), 'harness-fault');
});

// protects: historical spellings bypassing the one derivation
test('historical budget spellings canonicalise to the one kind and derive from the fact', () => {
  const progressing = budgetFact('turn', { turnsCompleted: 40, toolCallsExecuted: 60 });
  for (const kind of [
    'planning-turn-limit',
    'native-review-timeout',
    parseAbortFailureKind('retry_exhausted:native-review-timeout'),
    parseAbortFailureKind('terminal_stage_failure:planning-turn-limit'),
  ]) {
    assert.equal(classifyArmFault({ failureKind: kind }), 'unknown-fault', `${kind} without fact`);
    assert.equal(classifyArmFault({ failureKind: kind, budgetExhausted: progressing }), 'model-fault', `${kind} with fact`);
  }
});

// protects: HOK-3382 — a pre-rename model-time fact losing its fault class after the rename
test('a historical wall_clock fact normalizes to model_time and derives the same class', () => {
  const legacy = {
    kind: 'wall_clock',
    stopReason: 'wall_clock_limit',
    limit: 3_600_000,
    used: 3_600_000,
    progress: { turnsCompleted: 92, toolCallsExecuted: 116, wallClockMs: 3_600_000 },
  };
  const fact = parseBudgetExhaustedFact(legacy);
  assert.ok(fact);
  assert.equal(fact.kind, 'model_time');
  assert.equal(fact.stopReason, 'model_time_limit');
  assert.equal(
    classifyArmFault({ failureKind: 'native-stage-timeout', budgetExhausted: fact }),
    classifyArmFault({ failureKind: 'native-stage-timeout', budgetExhausted: { ...fact, kind: 'model_time' } }),
  );
});

// protects: a genuine provider failure being reclassified by the budget rule
test('a genuine upstream 5xx still classifies as provider-fault', () => {
  assert.equal(classifyArmFault({ failureKind: 'provider-transient-error', detail: '502 Bad Gateway' }), 'provider-fault');
  assert.equal(
    classifyArmFault({ failureKind: 'native-provider-error', detail: 'provider-transient-error: 503 service unavailable' }),
    'provider-fault',
  );
});
