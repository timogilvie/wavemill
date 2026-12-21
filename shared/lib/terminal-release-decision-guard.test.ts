import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { checkGuardSource } from '../../tools/lib/source-guard.ts';
import { TERMINAL_RELEASE_DECISION_GUARD } from './terminal-release-decision-guard.ts';

describe('terminal release decision guard', () => {
  it('rejects classifier verdict returns and cleanup git cherry calls', () => {
    const branch = 'export function decideTerminalTask() { if (classified.classification === "safe") { return decision; } }';
    assert.ok(checkGuardSource(TERMINAL_RELEASE_DECISION_GUARD, 'shared/lib/terminal-inbox-cleanup.ts', branch).some(f => f.pattern === 'classifier-verdict-early-return'));
    assert.ok(checkGuardSource(TERMINAL_RELEASE_DECISION_GUARD, 'shared/lib/wavemill-common.sh', 'git -C "$repo" cherry "$base" "$branch"').some(f => f.pattern === 'git-cherry-cleanup'));
  });
  it('allows evidence-only classification and the change-identity primitive', () => {
    assert.deepEqual(checkGuardSource(TERMINAL_RELEASE_DECISION_GUARD, 'shared/lib/terminal-inbox-cleanup.ts', 'if (classified) { evidence = classified.worktreeIdentity; }'), []);
    assert.deepEqual(checkGuardSource(TERMINAL_RELEASE_DECISION_GUARD, 'shared/lib/change-identity.ts', 'git cherry <head>'), []);
  });
});

describe('physical-step-needs-decision-head structural check', () => {
  const FILE = 'shared/lib/wavemill-common.sh';

  it('fires when cleanup_completed_task calls safe_remove without $decision_head', () => {
    const source = [
      'cleanup_completed_task() {',
      '  safe_remove_task_worktree_and_branch \\',
      '    "$wt_dir" "$task_branch" "$base" "cleanup_completed_task" "$issue" "$pr"',
      '}',
    ].join('\n');
    const findings = checkGuardSource(TERMINAL_RELEASE_DECISION_GUARD, FILE, source);
    assert.ok(findings.some(f => f.pattern === 'physical-step-needs-decision-head'));
  });

  it('passes when the call includes "$decision_head" as the 7th arg', () => {
    const source = [
      'cleanup_completed_task() {',
      '  safe_remove_task_worktree_and_branch \\',
      '    "$wt_dir" "$task_branch" "$base" "cleanup_completed_task" "$issue" "$pr" "$decision_head"',
      '}',
    ].join('\n');
    const findings = checkGuardSource(TERMINAL_RELEASE_DECISION_GUARD, FILE, source);
    assert.ok(!findings.some(f => f.pattern === 'physical-step-needs-decision-head'));
  });

  it('ignores calls to safe_remove outside cleanup_completed_task', () => {
    const source = [
      'some_other_function() {',
      '  safe_remove_task_worktree_and_branch "$wt_dir" "$b" "$base" "ctx" "$i" "$p"',
      '}',
    ].join('\n');
    const findings = checkGuardSource(TERMINAL_RELEASE_DECISION_GUARD, FILE, source);
    assert.ok(!findings.some(f => f.pattern === 'physical-step-needs-decision-head'));
  });

  it('is not applied to files other than wavemill-common.sh', () => {
    const source = [
      'cleanup_completed_task() {',
      '  safe_remove_task_worktree_and_branch "$wt_dir" "$b" "$base" "ctx" "$i" "$p"',
      '}',
    ].join('\n');
    const findings = checkGuardSource(TERMINAL_RELEASE_DECISION_GUARD, 'shared/lib/wavemill-monitor.sh', source);
    assert.ok(!findings.some(f => f.pattern === 'physical-step-needs-decision-head'));
  });
});
