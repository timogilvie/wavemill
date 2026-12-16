// protects: HOK-3371 — the Ready-failure-policy guard fires on a Ready-failure
// branch that never names the failure policy, on the retired github-api stage
// default, and on any live reference to the retired failed-ready-recheck
// bucket; a compliant branch and comment-only mentions stay clean.
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { checkGuardSource } from '../../tools/lib/source-guard.ts';
import { READY_FAILURE_POLICY_GUARD } from './ready-failure-policy-guard.ts';

const compliantFailedBlock = [
  'run_failed_ready_block() {',
  '  if [[ "$ready_status" == "failed" ]]; then',
  '    if ready_failure_classify_and_act "$ISSUE" "$SLUG" "$state_dir" "$wt" "$branch" "$base" "$PR" "$WIN" "$head"; then',
  '      ready_disposition=0',
  '    else',
  '      ready_disposition=$?',
  '    fi',
  '  fi',
  '}',
].join('\n');

test('a Ready-failure branch that dispatches through the policy is clean', () => {
  const findings = checkGuardSource(READY_FAILURE_POLICY_GUARD, 'shared/lib/wavemill-monitor.sh', compliantFailedBlock);
  assert.deepEqual(findings, []);
});

test('a Ready-failure branch without a policy call is a finding', () => {
  const bogus = [
    'run_failed_ready_block() {',
    '  if [[ "$ready_status" == "failed" ]]; then',
    '    echo "Bypassing policy"',
    '    marker_write "$state_dir/.ready-failed"',
    '  fi',
    '}',
  ].join('\n');
  const findings = checkGuardSource(READY_FAILURE_POLICY_GUARD, 'shared/lib/wavemill-monitor.sh', bogus);
  assert.equal(findings.length, 1);
  assert.equal(findings[0].pattern, 'ready-failure-branch-without-policy');
  assert.equal(findings[0].line, 2);
});

test('a policy call beyond the branch does not satisfy the anchor', () => {
  // The policy call sits further out than the branch window, so the
  // hand-inserted branch still fires.
  const distant = [
    'run_failed_ready_block() {',
    '  if [[ "$ready_status" == "failed" ]]; then',
    '    echo "Bypassing policy"',
    '  fi',
    ...Array.from({ length: 70 }, (_, i) => `  log "filler ${i}"`),
    '  ready_failure_classify_and_act "$ISSUE" "$SLUG" "$state_dir" "$wt" "$b" "$base" "$PR" "$WIN" "$head"',
    '}',
  ].join('\n');
  const findings = checkGuardSource(READY_FAILURE_POLICY_GUARD, 'shared/lib/wavemill-monitor.sh', distant);
  assert.equal(findings.length, 1);
  assert.equal(findings[0].pattern, 'ready-failure-branch-without-policy');
});

test('the github-api stage default is forbidden', () => {
  const findings = checkGuardSource(READY_FAILURE_POLICY_GUARD, 'shared/lib/wavemill-monitor.sh', 'transition_stage="github-api"');
  assert.equal(findings.length, 1);
  assert.equal(findings[0].pattern, 'github-api-fallback-stage-default');
});

test('the retired failed-ready-recheck bucket is forbidden in code but not in prose', () => {
  const code = checkGuardSource(READY_FAILURE_POLICY_GUARD, 'shared/lib/wavemill-monitor.sh', 'increment_failed_ready_recheck_count "$dir" "$head"');
  assert.equal(code.length, 1);
  assert.equal(code[0].pattern, 'legacy-failed-ready-recheck-bucket');
  const prose = checkGuardSource(READY_FAILURE_POLICY_GUARD, 'shared/lib/wavemill-monitor.sh', '# The failed-ready-recheck bucket is retired (HOK-3371).');
  assert.deepEqual(prose, []);
});

test('the suppression marker exempts one line', () => {
  const suppressed = [
    '# allow-ready-failure-policy: upgrade-compatibility shim kept for in-flight sessions',
    // allow-template-curly: fixture quotes the shim line verbatim; "${bucket}" is literal text under test, not an interpolation.
    "const name = bucket === 'failed-ready-recheck' ? '.failed-ready-recheck-exhausted' : `.retry-${bucket}-exhausted`;",
  ].join('\n');
  const findings = checkGuardSource(READY_FAILURE_POLICY_GUARD, 'tools/observer.ts', suppressed);
  assert.deepEqual(findings, []);
});

// --- HOK-3513: no conflict park outside the Ready launcher ---

test('a reintroduced watchdog conflict park fires', () => {
  const bogus = [
    'export function classifyReadyTask(snapshot, githubTruth) {',
    "  if (githubTruth.mergeable === 'CONFLICTING' || githubTruth.mergeStateStatus === 'DIRTY') {",
    "    return { kind: 'needs-user', detail: 'PR has real merge conflicts on GitHub.' };",
    '  }',
    '}',
  ].join('\n');
  const findings = checkGuardSource(READY_FAILURE_POLICY_GUARD, 'shared/lib/ready-watchdog.ts', bogus);
  assert.equal(findings.length, 1);
  assert.equal(findings[0].pattern, 'conflict-park-outside-ready-launcher');
  assert.equal(findings[0].line, 2);
});

test("the Ready launcher's own conflict handling is exempt", () => {
  const launcher = [
    'launch_ready_phase() {',
    '  if [[ "$merge_status" == "CONFLICTED" ]]; then',
    '    escalate_operator_attention "$state_dir" exhausted conflict-remediation-relaunch "$reason" || true',
    '    set_window_attention_state "$win" needs-user',
    '  fi',
    '}',
  ].join('\n');
  assert.deepEqual(checkGuardSource(READY_FAILURE_POLICY_GUARD, 'shared/lib/wavemill-monitor.sh', launcher), []);
});

test('a conflict read with no park near it is clean', () => {
  const predicate = [
    'export function readyVerdictInvalidation(pr) {',
    "  if (pr.ci?.mergeStateStatus === 'DIRTY') return 'conflict';",
    '  return null;',
    '}',
  ].join('\n');
  assert.deepEqual(checkGuardSource(READY_FAILURE_POLICY_GUARD, 'shared/lib/merge-queue.ts', predicate), []);
});

test('a park far below the conflict read is a different decision', () => {
  const distant = [
    "const conflicted = githubTruth.mergeable === 'CONFLICTING';",
    ...Array.from({ length: 20 }, (_, i) => `const filler${i} = ${i};`),
    "setWindowAttentionState(win, 'needs-user');",
  ].join('\n');
  assert.deepEqual(checkGuardSource(READY_FAILURE_POLICY_GUARD, 'shared/lib/ready-watchdog.ts', distant), []);
});

test('prose that names a conflict and a park never fires', () => {
  const prose = [
    '# A CONFLICTING PR used to park at needs-user; HOK-3513 routes it through the invalidation.',
    '# A DIRTY read now re-runs Ready (mark_ready_stale is not its end state).',
  ].join('\n');
  assert.deepEqual(checkGuardSource(READY_FAILURE_POLICY_GUARD, 'shared/lib/wavemill-monitor.sh', prose), []);
});
// protects: HOK-3603 — Ready must use typed failure kinds for drift signals.
test('Ready free-text drift matching is forbidden and suppressible with a reason', () => {
  const bad = `grep -Eqi 'non-fast-forward' "$detail"`;
  const finding = checkGuardSource(READY_FAILURE_POLICY_GUARD, 'shared/lib/wavemill-monitor.sh', bad);
  assert.ok(finding.length >= 1);
  assert.equal(finding[0].pattern, 'ready-free-text-drift-classification');
  const suppressed = `# allow-ready-failure-kind: legacy compatibility\n${bad}`;
  assert.deepEqual(checkGuardSource(READY_FAILURE_POLICY_GUARD, 'shared/lib/wavemill-monitor.sh', suppressed), []);
  const watchdog = 'const drift = /diverg/.test(detail);';
  const watchdogFinding = checkGuardSource(READY_FAILURE_POLICY_GUARD, 'shared/lib/ready-watchdog.ts', watchdog);
  assert.equal(watchdogFinding[0].pattern, 'ready-free-text-drift-classification');
});

// --- HOK-3654: no private refusal-reason extraction or inline certification lists ---

test('a private reason= regex applied to a REFUSAL variable is a finding', () => {
  const bogus = [
    'handle_bad_launch() {',
    '  local reason=""',
    '  [[ "$REMEDIATION_LAUNCH_REFUSAL" =~ reason=([a-z-]+) ]] && reason="${BASH_REMATCH[1]}"', // allow-template-curly: test fixture contains shell code with ${BASH_REMATCH[1]} array expansion
    '  echo "got reason: $reason"',
    '}',
  ].join('\n');
  const findings = checkGuardSource(READY_FAILURE_POLICY_GUARD, 'shared/lib/wavemill-monitor.sh', bogus);
  assert.equal(findings.length, 1);
  assert.equal(findings[0].pattern, 'private-refusal-reason-regex');
});

test('agent_parse_refusal_line call with a REFUSAL variable is clean', () => {
  const good = [
    'handle_good_launch() {',
    '  agent_parse_refusal_line "$REMEDIATION_LAUNCH_REFUSAL"',
    '  local reason="$AGENT_REFUSAL_LAST_REASON"',
    '}',
  ].join('\n');
  assert.deepEqual(checkGuardSource(READY_FAILURE_POLICY_GUARD, 'shared/lib/wavemill-monitor.sh', good), []);
});

test('a private shell list of transient certifications is a finding', () => {
  const bogus = "local transient_certifications=' missing-tsx resolver-failed '";
  const findings = checkGuardSource(READY_FAILURE_POLICY_GUARD, 'shared/lib/wavemill-monitor.sh', bogus);
  assert.equal(findings.length, 1);
  assert.equal(findings[0].pattern, 'shell-refusal-certification-list');
});

test('a private shell list of deterministic reasons is a finding', () => {
  const bogus = "local deterministic_reasons=' unknown-model uncertified '";
  const findings = checkGuardSource(READY_FAILURE_POLICY_GUARD, 'shared/lib/wavemill-monitor.sh', bogus);
  assert.equal(findings.length, 1);
  assert.equal(findings[0].pattern, 'shell-refusal-certification-list');
});

test('prose mentioning transient_certifications is clean', () => {
  const prose = '# The old transient_certifications list was deleted in HOK-3654.';
  assert.deepEqual(checkGuardSource(READY_FAILURE_POLICY_GUARD, 'shared/lib/wavemill-monitor.sh', prose), []);
});
