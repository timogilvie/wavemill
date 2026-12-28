import type { GuardSpec, StructuralMatch } from '../../tools/lib/source-guard.ts';

/**
 * Find all `if [[ "$review_status" == "failed" ]]` statements in monitor branches.
 * They must call `_monitor_recover_failed_stage` within the same if block.
 */
export function reviewStatusFailedWithoutDispatch(sourceText: string): StructuralMatch[] {
  const matches: StructuralMatch[] = [];
  const lines = sourceText.split(/\r?\n/);

  lines.forEach((line, index) => {
    if (/^\s*#/.test(line)) return;
    if (!/if \[\[\s*"\$review_status"\s*==\s*"failed"\s*\]\]/.test(line)) return;

    // Find the matching fi for this if statement, checking if _monitor_recover_failed_stage is called
    let braceDepth = 0;
    let foundDispatch = false;
    for (let i = index; i < lines.length; i++) {
      const checkLine = lines[i];

      // Skip comments
      if (/^\s*#/.test(checkLine)) continue;

      // Count nested if/then/fi. Every `if` (single- or double-bracket, or a
      // bare command) needs a matching `fi`, so match on `if` itself rather
      // than `if [[` alone -- a single-bracket if nested in the block would
      // otherwise close the outer block's depth count early on its own `fi`.
      if (/\bif\b/.test(checkLine)) braceDepth++;
      if (/\bfi\b/.test(checkLine) && braceDepth > 0) {
        braceDepth--;
        if (braceDepth === 0) {
          // End of this if block
          if (!foundDispatch) {
            matches.push({ line: index + 1, column: 1, detail: 'review_status == "failed" without _monitor_recover_failed_stage dispatch' });
          }
          break;
        }
      }

      if (/_monitor_recover_failed_stage/.test(checkLine)) {
        foundDispatch = true;
      }
    }
  });

  return matches;
}

/**
 * Inside handle_review_gate_refusal's code-failure arm, flag any branching on pr_number
 * that affects the return code or set_task_phase call. The fix routes all code-failure
 * refusals through the same path regardless of PR existence (HOK-3695).
 */
export function reviewGateRefusalPrNumberFork(sourceText: string): StructuralMatch[] {
  const matches: StructuralMatch[] = [];
  const lines = sourceText.split(/\r?\n/);

  // Find the handle_review_gate_refusal function
  let funcStart = -1;
  for (let i = 0; i < lines.length; i++) {
    if (/^handle_review_gate_refusal\(\)/.test(lines[i])) {
      funcStart = i;
      break;
    }
  }
  if (funcStart === -1) return matches;

  // Find the code-failure case arm
  let codeFailureStart = -1;
  let codeFailureEnd = -1;
  for (let i = funcStart; i < lines.length; i++) {
    if (/^\s*code-failure\)/.test(lines[i])) {
      codeFailureStart = i;
    }
    if (codeFailureStart !== -1 && /^\s*;;/.test(lines[i])) {
      codeFailureEnd = i;
      break;
    }
  }

  if (codeFailureStart === -1) return matches;

  // Check the code-failure arm for pr_number branching on return/set_task_phase
  const armEnd = codeFailureEnd === -1 ? Math.min(codeFailureStart + 100, lines.length) : codeFailureEnd;
  const armText = lines.slice(codeFailureStart, armEnd).join('\n');

  // Look for the pattern: if [[ -n "$pr_number" ]] followed by set_task_phase or return
  const prNumberCheck = /if\s+\[\[\s*-n\s+"\$pr_number"\s*\]\]/;
  if (prNumberCheck.test(armText)) {
    // Found the pr_number check; now verify it's followed by set_task_phase or return
    const afterCheck = armText.split(prNumberCheck)[1] || '';
    if (/(set_task_phase|return)/.test(afterCheck)) {
      matches.push({
        line: codeFailureStart + 1,
        column: 1,
        detail: 'code-failure arm should not branch on pr_number for the return contract'
      });
    }
  }

  return matches;
}

export const REVIEW_FAILURE_DISPATCH_GUARD: GuardSpec = {
  name: 'review-failure-dispatch',
  findingNoun: 'failed review dispatch(es) that bypass the unified remediation path',
  suppressionMarker: 'allow-review-failure-dispatch',
  allowlistFile: 'tools/review-failure-dispatch-allowlist.txt',
  invariantPaths: [
    'shared/lib/review-failure-dispatch-guard.ts',
    'tools/check-review-failure-dispatch.ts', // install-paths: allow invariantPaths list, not an argv target
  ],
  invariantDocs: ['docs/invariants/review-failure-dispatch.md'],
  patterns: [],
  structuralChecks: [
    {
      name: 'review-status-failed-without-dispatch',
      description: 'every `review_status == "failed"` check must call _monitor_recover_failed_stage',
      scopedPaths: ['shared/lib/'],
      find: (sourceText, file) => (file === 'shared/lib/wavemill-monitor.sh' ? reviewStatusFailedWithoutDispatch(sourceText) : []),
    },
    {
      name: 'review-gate-refusal-pr-number-fork',
      description: 'code-failure arm in handle_review_gate_refusal never branches on pr_number for the return',
      scopedPaths: ['shared/lib/'],
      find: (sourceText, file) => (file === 'shared/lib/wavemill-monitor.sh' ? reviewGateRefusalPrNumberFork(sourceText) : []),
    }
  ],
  remediation: [
    'All review status == "failed" checks must dispatch to _monitor_recover_failed_stage within the same conditional block.',
    'The code-failure arm of handle_review_gate_refusal must return 6 and call set_task_phase unconditionally, with or without a PR.',
  ],
};
