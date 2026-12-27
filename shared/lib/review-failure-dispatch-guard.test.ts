import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkGuardSource, formatGuardResult, runSourceGuard } from '../../tools/lib/source-guard.ts';
import { REVIEW_FAILURE_DISPATCH_GUARD } from './review-failure-dispatch-guard.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const FILE = 'shared/lib/wavemill-monitor.sh';

describe('review-failure-dispatch guard', () => {
  it('allows a failed branch that dispatches to the review stage', () => {
    const source = 'if [[ "$review_status" == "failed" ]]; then\n'
      + '  _monitor_recover_failed_stage "$ISSUE" "$FEATURE_DIR" "$WIN" "review"\n'
      + 'fi\n';
    assert.deepEqual(checkGuardSource(REVIEW_FAILURE_DISPATCH_GUARD, FILE, source), []);
  });

  it('rejects a failed branch with no dispatch at all', () => {
    const source = 'if [[ "$review_status" == "failed" ]]; then\n'
      + '  restore_review_task_window "$ISSUE"\n'
      + 'fi\n';
    assert.equal(checkGuardSource(REVIEW_FAILURE_DISPATCH_GUARD, FILE, source).length, 1);
  });

  it('allows a nested single-bracket if inside the failed block without closing early', () => {
    // A `fi` from a nested single-bracket if must not be mistaken for the
    // outer block's own close before the real dispatch line is reached.
    const source = 'if [[ "$review_status" == "failed" ]]; then\n'
      + '  if [ -n "$pr_number" ]; then\n'
      + '    log "status" "PR #$pr_number"\n'
      + '  fi\n'
      + '  _monitor_recover_failed_stage "$ISSUE" "$FEATURE_DIR" "$WIN" "review"\n'
      + 'fi\n';
    assert.deepEqual(checkGuardSource(REVIEW_FAILURE_DISPATCH_GUARD, FILE, source), []);
  });

  it('rejects a commented-out failed-status check', () => {
    const source = '# if [[ "$review_status" == "failed" ]]; then\n'
      + '#   restore_review_task_window "$ISSUE"\n'
      + '# fi\n';
    assert.deepEqual(checkGuardSource(REVIEW_FAILURE_DISPATCH_GUARD, FILE, source), []);
  });

  it('only scans shared/lib/wavemill-monitor.sh for the status-dispatch check', () => {
    const source = 'if [[ "$review_status" == "failed" ]]; then\n'
      + '  restore_review_task_window "$ISSUE"\n'
      + 'fi\n';
    assert.deepEqual(checkGuardSource(REVIEW_FAILURE_DISPATCH_GUARD, 'shared/lib/other.sh', source), []);
  });

  it('rejects a pr_number fork returning from the code-failure arm', () => {
    const source = 'handle_review_gate_refusal() {\n'
      + '  case "$disposition" in\n'
      + '    code-failure)\n'
      + '      if [[ -n "$pr_number" ]]; then\n'
      + '        set_task_phase "$issue" review\n'
      + '        return 6\n'
      + '      fi\n'
      + '      return 1\n'
      + '      ;;\n'
      + '  esac\n'
      + '}\n';
    assert.equal(checkGuardSource(REVIEW_FAILURE_DISPATCH_GUARD, FILE, source).length, 1);
  });

  it('allows a code-failure arm with no pr_number branching', () => {
    const source = 'handle_review_gate_refusal() {\n'
      + '  case "$disposition" in\n'
      + '    code-failure)\n'
      + '      write_stage_result "$state_dir" review failed "$current_agent"\n'
      + '      set_task_phase "$issue" review\n'
      + '      return 6\n'
      + '      ;;\n'
      + '  esac\n'
      + '}\n';
    assert.deepEqual(checkGuardSource(REVIEW_FAILURE_DISPATCH_GUARD, FILE, source), []);
  });

  it('allows a pr_number check elsewhere in the function, outside the code-failure arm', () => {
    const source = 'handle_review_gate_refusal() {\n'
      + '  [[ -z "$pr_number" ]] || strip_ready_label_if_review_not_passed "$wt_dir" "$pr_number" "$state_dir"\n'
      + '  case "$disposition" in\n'
      + '    code-failure)\n'
      + '      set_task_phase "$issue" review\n'
      + '      return 6\n'
      + '      ;;\n'
      + '  esac\n'
      + '}\n';
    assert.deepEqual(checkGuardSource(REVIEW_FAILURE_DISPATCH_GUARD, FILE, source), []);
  });

  it('passes at HEAD', () => {
    const result = runSourceGuard(REVIEW_FAILURE_DISPATCH_GUARD, root);
    assert.deepEqual(result.findings, [], formatGuardResult(REVIEW_FAILURE_DISPATCH_GUARD, result));
  });
});
