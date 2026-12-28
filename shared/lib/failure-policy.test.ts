import assert from 'node:assert/strict';
import test from 'node:test';
import { classifyArmFault } from './arm-failure-taxonomy.ts';
import {
  DEFAULT_RETRY_ATTEMPTS,
  OPERATOR_DECISIONS,
  TERMINAL_ALLOWLIST,
  TERMINAL_CODES_BEFORE_HOK_3176,
  TRANSIENT_LAUNCH_REFUSAL_CERTIFICATIONS,
  canonicalFailureKind,
  classifyFailure,
  classifyLaunchRefusal,
  detectFailureKind,
  isOperatorDecisionCode,
  isTerminalKind,
  nextActionFor,
  operatorDecisionFor,
  retryBucketFor,
  terminalCauseFor,
} from './failure-policy.ts';

test('terminal-allowlist-is-explicit: every entry has a code, reason, and pinned test', () => {
  const codes = new Set<string>();
  for (const cause of TERMINAL_ALLOWLIST) {
    assert.match(cause.code, /^[a-z_-]+$/, `bad code ${cause.code}`);
    assert.ok(cause.reason.length > 20, `${cause.code} needs a real reason`);
    assert.match(cause.testRef, /^failure-policy\.test\.ts:terminal:/, `${cause.code} testRef`);
    assert.ok(!codes.has(cause.code), `duplicate allowlist code ${cause.code}`);
    codes.add(cause.code);
  }
  assert.ok(Object.isFrozen(TERMINAL_ALLOWLIST));
});

test('terminal-count-shrinks: fewer distinct terminal codes than before HOK-3176', () => {
  assert.ok(
    TERMINAL_ALLOWLIST.length < TERMINAL_CODES_BEFORE_HOK_3176,
    `allowlist grew to ${TERMINAL_ALLOWLIST.length} (was ${TERMINAL_CODES_BEFORE_HOK_3176})`,
  );
  const allStage = TERMINAL_ALLOWLIST.filter((cause) => !cause.challengeOnly);
  assert.equal(allStage.length, 10, 'all-stage terminals changed — update this pin deliberately');
});

// protects: the one escalation step accepting an operator-decision code that is
// not named by the policy, or rejecting a named one (HOK-3360).
test('operator-decisions-are-explicit: every entry has a code, reason, and pinned test', () => {
  const codes = new Set<string>();
  for (const decision of OPERATOR_DECISIONS) {
    assert.match(decision.code, /^[a-z-]+$/, `bad operator-decision code ${decision.code}`);
    assert.ok(decision.reason.length > 20, `${decision.code} needs a real reason`);
    assert.match(decision.testRef, /^failure-policy\.test\.ts:operator-decision:/, `${decision.code} testRef`);
    assert.ok(!codes.has(decision.code), `duplicate operator-decision code ${decision.code}`);
    codes.add(decision.code);
  }
  assert.ok(Object.isFrozen(OPERATOR_DECISIONS));
});

for (const code of [
  'merged-before-ready',
  'cross-pr-revert-unacknowledged',
  'challenge-comparison-stale',
  'operator-command-failed',
  'transition-code-failure',
  'merge-residue',
  // HOK-3386: a recognised interactive prompt whose operatorAction only a
  // human can answer; the stage-agent disposition escalates once per head.
  'stage-blocking-prompt',
]) {
  // The testRef suffix (operator-decision:<code>) is this pinned case.
  test(`operator-decision:${code} is a known escalation basis code`, () => {
    assert.ok(isOperatorDecisionCode(code), `${code} must be a known operator-decision`);
    assert.equal(operatorDecisionFor(code)?.code, code);
  });
}

test('operator-decision: unknown / empty codes are rejected', () => {
  assert.equal(isOperatorDecisionCode('not-a-real-code'), false);
  assert.equal(isOperatorDecisionCode(''), false);
  assert.equal(isOperatorDecisionCode(undefined), false);
  assert.equal(isOperatorDecisionCode(null), false);
  // A terminal allowlist code is not an operator-decision code.
  assert.equal(isOperatorDecisionCode('policy-denied'), false);
});

test('allowlist fault classes agree with classifyArmFault attribution', () => {
  for (const cause of TERMINAL_ALLOWLIST) {
    assert.equal(
      classifyArmFault({ failureKind: cause.code }),
      cause.faultClass,
      `${cause.code} faultClass drifted from arm-failure-taxonomy`,
    );
  }
});

for (const code of [
  // Positive saved-route refusal requires an audited intervention (HOK-3512).
  'recovery_contract_unavailable',
  'policy-denied',
  'cancelled',
  'provider-config-error',
  'claude-auth-environment-error',
  'context-window-exceeded',
  'tool-use-unsupported',
  'varied_model_unresolvable',
  'operator-gate',
  'task-budget-exhausted',
]) {
  test(`terminal:${code}`, () => {
    for (const challengeArm of [false, true]) {
      const decision = classifyFailure({ stage: 'coding', failureKind: code, challengeArm });
      assert.equal(decision.class, 'terminal');
      assert.equal(decision.cause?.code, code);
      assert.equal(decision.retryBucket, undefined);
    }
  });
}

test('terminal:recorded cost-kind task budget exhaustion is terminal; other budget kinds still retry', () => {
  const terminal = classifyFailure({
    stage: 'coding',
    failureKind: 'native-stage-timeout',
    handoffReason: 'budget_exhausted',
    budgetExhausted: { kind: 'cost' },
    challengeArm: true,
  });
  assert.equal(terminal.class, 'terminal');
  assert.equal(terminal.cause?.code, 'task-budget-exhausted');
  assert.equal(terminal.retryBucket, undefined);
  for (const kind of ['model_time', 'turn', 'tool_call', 'token']) {
    const retry = classifyFailure({
      stage: 'coding',
      failureKind: 'native-stage-timeout',
      handoffReason: 'budget_exhausted',
      budgetExhausted: { kind },
    });
    assert.equal(retry.class, 'retryable', kind);
    assert.equal(retry.retryBucket, 'stage-failure-coding', kind);
  }
});

test('terminal:challenge-only causes park challenge arms and retry everything else', () => {
  const challengeOnly = TERMINAL_ALLOWLIST.filter((cause) => cause.challengeOnly);
  assert.ok(challengeOnly.length > 0);
  for (const cause of challengeOnly) {
    assert.equal(classifyFailure({ stage: 'ready', failureKind: cause.code, challengeArm: true }).class, 'terminal');
    const solo = classifyFailure({ stage: 'ready', failureKind: cause.code, challengeArm: false });
    assert.equal(solo.class, 'retryable', `${cause.code} must not park a non-challenge task`);
    assert.equal(solo.retryBucket, 'stage-failure-ready');
  }
});

test('legacy aliases resolve to their canonical kind before the allowlist lookup', () => {
  assert.equal(canonicalFailureKind('invalid-model-id'), 'provider-config-error');
  assert.equal(canonicalFailureKind('openrouter-credits-exhausted'), 'provider-credit-exhausted');
  assert.equal(canonicalFailureKind('planning-artifact-invalid:missing_sections'), 'planning-artifact-invalid');
  assert.ok(isTerminalKind('invalid-model-id'));
  assert.ok(!isTerminalKind('openrouter-credits-exhausted'));
  assert.ok(!isTerminalKind(''));
  assert.equal(terminalCauseFor('ready-exhausted'), undefined);
  assert.equal(terminalCauseFor('ready-exhausted', true)?.code, 'ready-exhausted');
});

test('formerly terminal kinds now retry (HOK-3176 removals)', () => {
  for (const kind of [
    'native-unclassified',
    'provider-unknown-error',
    'provider-transient-error',
    'provider-rate-limited',
    'provider-quota-exhausted',
    'provider-credit-exhausted',
    'openrouter-credits-exhausted',
    'native-stage-timeout',
    'native-review-timeout',
    'empty-model-turn',
    'native-provider-error',
    'completion-protocol',
    'planning-artifact-invalid:missing_sections',
    'review-no-output',
    'coding-exited-without-result',
    'context-exhausted',
  ]) {
    const decision = classifyFailure({ stage: 'coding', failureKind: kind, challengeArm: true });
    assert.equal(decision.class, 'retryable', kind);
    assert.equal(decision.retryBucket, 'stage-failure-coding', kind);
  }
});

test('detectFailureKind keeps the monitor ladder precedence', () => {
  // HOK-3746: codex-model-retirement is no longer detected by parsing the
  // settle stamp's display text — the monitor's one settle reason rides on
  // the typed exitEvidence fact, read by classifyFailure before detectFailureKind
  // ever sees the (now generic, stage-agnostic) detail sentence.
  assert.equal(
    classifyFailure({ stage: 'review', detail: 'Interrupted: review agent codex-model-retirement', exitEvidence: { reason: 'codex-model-retirement' } }).failureKind,
    'codex-model-retirement',
  );
  assert.equal(detectFailureKind('Provider finish_reason: error', 'no_completion_artifact'), 'completion-protocol');
  assert.equal(detectFailureKind('anything', 'invalid_completion_artifact'), 'completion-protocol');
  assert.equal(detectFailureKind('who knows', 'provider_error'), 'native-provider-error');
  assert.equal(detectFailureKind('who knows'), 'native-unclassified');
  assert.equal(detectFailureKind(''), 'native-unclassified');
  assert.equal(detectFailureKind(null), 'native-unclassified');
  // A stacked provider fault wins over the HOK-3129 model-output shape.
  assert.equal(
    detectFailureKind('Native planning final artifact rejected: missing_plan (402 Payment Required)'),
    'provider-credit-exhausted',
  );
  assert.equal(
    detectFailureKind('Native planning final artifact rejected: missing_plan_sections after repair'),
    'planning-artifact-invalid:missing_plan_sections',
  );
  assert.equal(detectFailureKind('Native planning final artifact rejected:'), 'planning-artifact-invalid');
});

test('Claude key prompt and exhausted balance require one terminal auth decision without retry debit', () => {
  for (const detail of [
    'Detected a custom API key in your environment. Do you want to use this API key?',
    'Credit balance is too low',
    'Credit balance too low',
  ]) {
    const result = classifyFailure({ stage: 'coding', detail });
    assert.equal(result.failureKind, 'claude-auth-environment-error');
    assert.equal(result.class, 'terminal');
    assert.equal(result.retryBucket, undefined);
    assert.equal(classifyArmFault({ failureKind: result.failureKind }), 'harness-fault');
  }
});

// protects: HOK-3745 — a never-started launch (`agent-not-started`
// blockingPrompt) is not a known terminal cause; it falls to the default
// retryable classification, so `task-recovery-controller.ts`'s generic
// `settled + blockingPrompt → escalate` branch handles it, with no failed
// stage result and no relaunch.
test('agent-not-started is retryable with no terminal cause', () => {
  const result = classifyFailure({ stage: 'coding', failureKind: 'agent-not-started' });
  assert.equal(result.class, 'retryable');
  assert.equal(terminalCauseFor('agent-not-started'), undefined);
});

// protects: HOK-3769 — a review CLI with no credentials escalates once with
// the fix instead of spending review-infra relaunches.
test('review-cli-auth-failure is the terminal Claude auth fault with its own next action', () => {
  const typed = classifyFailure({ stage: 'review', failureKind: 'review-cli-auth-failure' });
  assert.equal(typed.class, 'terminal');
  assert.equal(typed.retryBucket, undefined);
  assert.match(typed.nextAction ?? '', /authenticate Claude as the mill user/);
  const detected = classifyFailure({ stage: 'review', detail: 'claude CLI returned is_error: Not logged in · Please run /login' });
  assert.equal(detected.failureKind, 'claude-auth-environment-error');
  assert.equal(detected.class, 'terminal');
});

test('code failures are recognised and carry their excerpt', () => {
  const conflict = 'Auto-merging a.ts\nCONFLICT (content): Merge conflict in a.ts\nerror: could not apply 1a2b3c4... HOK-1';
  const decision = classifyFailure({ stage: 'tend', detail: conflict });
  assert.equal(decision.class, 'code-failure');
  assert.equal(decision.codeFailureExcerpt, conflict);
  assert.match(decision.rationale, /CONFLICT/);

  assert.equal(classifyFailure({ stage: 'ready', ciCategory: 'deterministic-local', detail: 'lint' }).class, 'code-failure');
  assert.equal(classifyFailure({ stage: 'tend', failureKind: 'checks-failed', detail: 'unit: fail' }).class, 'code-failure');

  // HOK-3361 replay: a transition tool's contract assertion is mill code, not
  // the arm's change — the policy hands it to the operator, not the retry
  // budget (HOK-3371). The excerpt is the tool's own message.
  const stamp = 'Expected resolved_model for planner inherited';
  const stampDecision = classifyFailure({ stage: 'ready', detail: stamp });
  assert.equal(stampDecision.class, 'code-failure');
  assert.equal(stampDecision.codeFailureExcerpt, stamp);
});

test('transient signatures override code-failure kinds', () => {
  const decision = classifyFailure({
    stage: 'tend',
    failureKind: 'checks-failed',
    detail: 'unit: fail — The hosted runner encountered an error while running your job',
  });
  assert.equal(decision.class, 'retryable');
  assert.equal(decision.retryBucket, 'tend-transient-recovery');
  assert.equal(
    classifyFailure({ stage: 'tend', failureKind: 'checks-failed', ciCategory: 'transient-infra' }).class,
    'retryable',
  );
});

test('next actions: known kinds keep their hint, unknown kinds get the default', () => {
  assert.match(nextActionFor('context-window-exceeded'), /compressed context/);
  assert.match(nextActionFor('context-exhausted'), /larger-context model/);
  assert.match(nextActionFor('provider-credit-exhausted'), /top up OpenRouter credits/);
  assert.match(nextActionFor('openrouter-credits-exhausted'), /top up OpenRouter credits/);
  assert.match(nextActionFor('empty-model-turn'), /bounded continuation/);
  assert.match(nextActionFor('planning-artifact-invalid:missing_plan'), /structural validation/);
  assert.match(nextActionFor('native-unclassified'), /retries it with backoff/);
  assert.doesNotMatch(nextActionFor('coding-exited-without-result'), /durable commits preserved/);
  assert.equal(nextActionFor('never-seen'), 'inspect the native provider error, then relaunch the phase');
});

test('retry buckets and attempts are shared constants', () => {
  assert.equal(retryBucketFor('coding'), 'stage-failure-coding');
  assert.equal(retryBucketFor('tend'), 'tend-transient-recovery');
  assert.equal(DEFAULT_RETRY_ATTEMPTS, 3);
});

// protects: HOK-3603 — text signatures may classify untyped evidence, but a
// supplied non-code failure kind is the authoritative signal.
test('HOK-3603: typed Ready kind takes precedence over code-failure prose', () => {
  const detail = 'refusing to overwrite the remote branch';
  const untyped = classifyFailure({ stage: 'ready', detail });
  assert.equal(untyped.class, 'code-failure');

  const typed = classifyFailure({ stage: 'ready', failureKind: 'remote-divergence', detail });
  assert.equal(typed.class, 'retryable');
  assert.equal(typed.failureKind, 'remote-divergence');
});

// --- HOK-3654: launch-refusal classification via launchRefusal evidence ---

test('HOK-3654: a transient certification maps to coding-launch-resolver', () => {
  for (const cert of TRANSIENT_LAUNCH_REFUSAL_CERTIFICATIONS) {
    const result = classifyFailure({ stage: 'coding', launchRefusal: { reason: '', certification: cert } });
    assert.equal(result.retryBucket, 'coding-launch-resolver', `expected coding-launch-resolver for cert=${cert}`);
  }
});

test('HOK-3654: resolver-failed is retryable with coding-launch-resolver bucket', () => {
  const result = classifyFailure({ stage: 'coding', launchRefusal: { reason: '', certification: 'resolver-failed' } });
  assert.equal(result.retryBucket, 'coding-launch-resolver');
  assert.equal(result.class, 'retryable');
});

test('HOK-3654: a deterministic reason maps to coding-launch-refused (reroutable)', () => {
  const result = classifyFailure({ stage: 'coding', launchRefusal: { reason: 'unknown-model', certification: null } });
  assert.equal(result.retryBucket, 'coding-launch-refused');
  // Deterministic refusals are reroutable (Hokusai picks a different model),
  // not terminal; they never retry the identical model.
  assert.equal(result.class, 'retryable');
});

test('HOK-3654: empty reason + no certification defaults to coding-launch-resolver', () => {
  const result = classifyFailure({ stage: 'coding', launchRefusal: { reason: '', certification: null } });
  assert.equal(result.retryBucket, 'coding-launch-resolver');
});

test('HOK-3654: classifyLaunchRefusal helper produces the same bucket as classifyFailure', () => {
  const a = classifyLaunchRefusal(null, 'resolver-failed', 'coding');
  const b = classifyFailure({ stage: 'coding', launchRefusal: { reason: null, certification: 'resolver-failed' } });
  assert.equal(a.retryBucket, b.retryBucket);
  assert.equal(a.class, b.class);
});

test('HOK-3654: uncertified reason is deterministic regardless of certification', () => {
  const result = classifyFailure({ stage: 'coding', launchRefusal: { reason: 'uncertified', certification: null } });
  assert.equal(result.retryBucket, 'coding-launch-refused');
});

test('HOK-3654: certification takes priority over a deterministic reason', () => {
  // A transient certification wins even when reason would be deterministic.
  const result = classifyFailure({ stage: 'coding', launchRefusal: { reason: 'uncertified', certification: 'resolver-failed' } });
  assert.equal(result.retryBucket, 'coding-launch-resolver');
});
