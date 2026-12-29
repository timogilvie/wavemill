/**
 * Guard spec for the one-operator-command-executor invariant (HOK-3768).
 *
 * All task launches go through one executor: `process_new_monitor_commands`
 * (before free-slots check) + `process_deferred_monitor_commands` (Phase C
 * candidates-available branch). The low-level launcher `dispatch_task_and_persist`
 * is called only inside `launch_selected_task_lines`, never inline elsewhere
 * (the two duplicate Phase C blocks that inlined it have been deleted).
 *
 * See docs/invariants/operator-command-executor.md for the full invariant text.
 */
import type { GuardSpec, StructuralMatch } from '../../tools/lib/source-guard.ts';

/** The one function that may call dispatch_task_and_persist legitimately. */
const LEGITIMATE_CALLER = 'launch_selected_task_lines';

/** Finds dispatch_task_and_persist calls outside launch_selected_task_lines. */
export function findDispatchTaskAndPersistViolations(
  sourceText: string,
  filename: string,
): StructuralMatch[] {
  if (!filename.endsWith('wavemill-monitor.sh')) {
    return [];
  }

  const lines = sourceText.split(/\r?\n/);
  const matches: StructuralMatch[] = [];

  // Find the legitimate function's boundaries
  let legitimateStart = -1;
  let legitimateEnd = -1;
  for (let i = 0; i < lines.length; i++) {
    if (new RegExp(`^${LEGITIMATE_CALLER}\\(\\)`).test(lines[i])) {
      legitimateStart = i;
      // Find matching closing brace
      let depth = 0;
      for (let j = i; j < lines.length; j++) {
        const line = lines[j];
        depth += (line.match(/\{/g) || []).length;
        depth -= (line.match(/\}/g) || []).length;
        if (depth === 0 && j > i) {
          legitimateEnd = j;
          break;
        }
      }
      break;
    }
  }

  // Find all dispatch_task_and_persist calls
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!/dispatch_task_and_persist\s*\(/.test(line)) {
      continue;
    }

    // Skip the function definition line itself
    if (/^dispatch_task_and_persist\(\)/.test(line)) {
      continue;
    }

    // Check if this line is inside the legitimate function
    const isInside = legitimateStart >= 0 && i > legitimateStart && i <= legitimateEnd;

    // The line at definition (function signature) is allowed
    if (i === legitimateStart) {
      continue;
    }

    // Any call outside the legitimate function is a violation
    if (!isInside) {
      matches.push({
        line: i + 1,
        detail: `dispatch_task_and_persist must only be called from ${LEGITIMATE_CALLER}; use process_new_monitor_commands or process_deferred_monitor_commands instead (HOK-3768)`,
      });
    }
  }

  return matches.sort((a, b) => a.line - b.line);
}

/**
 * The one-command-executor guard (HOK-3768). Task launches are consolidated
 * into two functions: `process_new_monitor_commands` (runs every pass before
 * free-slots check; `re-review`/`advance` execute immediately) and
 * `process_deferred_monitor_commands` (retries deferred commands in Phase C).
 * The dispatcher `dispatch_task_and_persist` is called only from
 * `launch_selected_task_lines`.
 */
export const OPERATOR_COMMAND_EXECUTOR_GUARD: GuardSpec = {
  name: 'operator-command-executor',
  findingNoun: 'second dispatch_task_and_persist call site(s)',
  suppressionMarker: 'allow-operator-command-executor',
  allowlistFile: 'tools/operator-command-executor-allowlist.txt',
  invariantPaths: [
    'shared/lib/operator-command-executor-guard.ts',
    'tools/check-operator-command-executor.ts', // install-paths: allow invariantPaths list, not an argv target
    'shared/lib/wavemill-monitor.sh', // the monitored file itself
  ],
  invariantDocs: ['docs/invariants/operator-command-executor.md'],
  patterns: [],
  structural: [
    {
      description: 'dispatch_task_and_persist called outside launch_selected_task_lines',
      check: findDispatchTaskAndPersistViolations,
    },
  ],
  remediation: [
    'dispatch_task_and_persist is called only from launch_selected_task_lines.',
    'All other task launches must go through process_new_monitor_commands',
    '(executes re-review/advance immediately) or process_deferred_monitor_commands',
    '(retries deferred select/enter with real context in Phase C).',
  ],
  ratchet: true,
  requireAllowlistReason: true,
};
