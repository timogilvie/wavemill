import type { GuardSpec, StructuralMatch } from '../../tools/lib/source-guard.ts';

/**
 * Find places where review_status == "failed" but _monitor_recover_failed_stage
 * is not called in the same conditional block.
 */
export function reviewStatusFailedWithoutDispatch(sourceText: string): StructuralMatch[] {
  const matches: StructuralMatch[] = [];
  const lines = sourceText.split(/\r?\n/);
  
  lines.forEach((text, lineIdx) => {
    if (/^\s*#/.test(text)) return;
    // Look for: if [[ "$review_status" == "failed" ]]
    const match = /if\s+\[\[\s*"\$review_status"\s*==\s*"failed"/i.exec(text);
    if (!match) return;

    // Find the matching fi
    let depth = 1;
    let foundDispatch = false;
    for (let i = lineIdx + 1; i < lines.length && depth > 0; i++) {
      const line = lines[i];
      if (/^\s*#/.test(line)) continue;
      
      // Count nested if/fi. Match both single- and double-bracket `if`
      // (`if [` and `if [[`) so a nested single-bracket block's own `fi`
      // doesn't look like the outer block's close.
      const ifCount = (line.match(/\bif\s+\[/g) || []).length;
      const fiCount = (line.match(/\bfi\b/g) || []).length;
      depth += ifCount - fiCount;
      
      if (depth === 0) {
        // We found the matching fi
        break;
      }
      
      // Check if this line calls _monitor_recover_failed_stage
      if (/_monitor_recover_failed_stage/.test(line)) {
        foundDispatch = true;
      }
    }
    
    if (!foundDispatch) {
      matches.push({
        line: lineIdx + 1,
        column: match.index + 1,
        detail: 'review_status == "failed" without _monitor_recover_failed_stage dispatch',
      });
    }
  });
  
  return matches;
}

/**
 * Find if [[ -n "$pr_number" ]] branches in handle_review_gate_refusal's
 * code-failure arm that condition the return or set_task_phase behavior.
 */
export function reviewGateRefusalPrNumberFork(sourceText: string): StructuralMatch[] {
  const matches: StructuralMatch[] = [];
  const lines = sourceText.split(/\r?\n/);
  
  // Find the handle_review_gate_refusal function and locate code-failure) arm
  let inFunction = false;
  let functionStart = -1;
  let inCodeFailure = false;
  let codeFailureStart = -1;
  let codeFailureEnd = -1;
  
  for (let i = 0; i < lines.length; i++) {
    const text = lines[i];
    
    if (/^\s*handle_review_gate_refusal\(\)/.test(text)) {
      inFunction = true;
      functionStart = i;
    }
    
    if (inFunction && /^\s*code-failure\)/.test(text)) {
      inCodeFailure = true;
      codeFailureStart = i;
    }
    
    if (inCodeFailure && /^\s*;;/.test(text)) {
      codeFailureEnd = i;
      break;
    }
  }
  
  if (codeFailureStart < 0 || codeFailureEnd < 0) {
    return matches; // Could not find the arm
  }
  
  // Within the code-failure arm, look for: if [[ -n "$pr_number" ]]
  // that conditions return or set_task_phase
  for (let i = codeFailureStart; i < codeFailureEnd; i++) {
    const text = lines[i];
    
    // Skip lines that are just the guard clause for strip_ready_label_if_review_not_passed
    // Pattern: [[ -z "$pr_number" ]] || strip_ready_label_if_review_not_passed
    if (/\[\[\s*-z\s*"\$pr_number"\s*\]\]\s*\|\|.*strip_ready_label/.test(text)) {
      continue;
    }
    
    // Look for: if [[ -n "$pr_number" ]]
    const match = /if\s+\[\[\s*-n\s*"\$pr_number"\s*\]\]/.exec(text);
    if (!match) continue;
    
    // This is a fork on pr_number in the code-failure arm
    matches.push({
      line: i + 1,
      column: match.index + 1,
      detail: 'code-failure arm should not fork on pr_number',
    });
  }
  
  return matches;
}

export const REVIEW_FAILURE_DISPATCH_GUARD: GuardSpec = {
  name: 'review-failure-dispatch',
  findingNoun: 'failed review(s) that bypass the unified dispatch',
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
      description: 'every review_status == "failed" branch must call _monitor_recover_failed_stage',
      scopedPaths: ['shared/lib/'],
      find: (sourceText, file) => (file.endsWith('wavemill-monitor.sh') ? reviewStatusFailedWithoutDispatch(sourceText) : []),
    },
    {
      name: 'review-gate-refusal-pr-number-fork',
      description: 'handle_review_gate_refusal code-failure arm must not branch on pr_number',
      scopedPaths: ['shared/lib/'],
      find: (sourceText, file) => (file.endsWith('wavemill-monitor.sh') ? reviewGateRefusalPrNumberFork(sourceText) : []),
    },
  ],
  remediation: [
    'All failed review results dispatch through _monitor_recover_failed_stage, with or without a PR.',
    'handle_review_gate_refusal returns 6 uniformly for code-failure, regardless of pr_number.',
  ],
};
