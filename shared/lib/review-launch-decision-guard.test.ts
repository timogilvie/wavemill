import test from 'node:test';
import assert from 'node:assert/strict';
import { checkGuardSource } from '../../tools/lib/source-guard.ts';
import { REVIEW_LAUNCH_DECISION_GUARD } from './review-launch-decision-guard.ts';

const findings = (source: string) =>
  checkGuardSource(REVIEW_LAUNCH_DECISION_GUARD, 'shared/lib/example.sh', source).map((finding) => finding.line);

test('a bare review launch is a finding, whichever launcher it uses', () => {
  for (const launcher of ['launch_review_phase', 'launch_review_for_missing_evidence', 'relaunch_review_after_infra_recovery']) {
    assert.deepEqual(findings(`if ready; then\n  ${launcher} "$issue" "$slug" || rc=$?\nfi\n`), [2]);
  }
  assert.deepEqual(findings('_run_phase_launch review launch_review_phase "$issue"\n'), [1]);
});

test('a decision consulted elsewhere does not cover a bare launch', () => {
  assert.deepEqual(findings('launch_review_at_head "$i" "$f" "$w" launch_review_phase "$i"\nlaunch_review_phase "$i"\n'), [2]);
  assert.deepEqual(findings('review_launch_needed "$i" "$f" "$w" "$h" || true\nlaunch_review_phase "$i"\n'), [2]);
});

test('a launch run by the gate passes, on one line or continued', () => {
  assert.deepEqual(findings('launch_review_at_head "$i" "$f" "$w" launch_review_phase "$i" || rc=$?\n'), []);
  assert.deepEqual(findings('launch_review_at_head "$i" "$f" "$w" \\\n  launch_review_for_missing_evidence "$i" || rc=$?\n'), []);
});

test('definitions, existence probes, comments and explained exemptions pass', () => {
  assert.deepEqual(findings([
    'launch_review_phase() {',
    '# launch_review_phase is described here',
    'declare -F launch_review_phase >/dev/null',
    '# allow-review-launch-decision: operator command',
    'launch_review_phase "$issue"',
  ].join('\n')), []);
});
