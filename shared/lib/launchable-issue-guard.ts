/**
 * Preflight guard for the one-launchable-issue-predicate invariant (HOK-3717):
 * `isLaunchableIssue` in shared/lib/workflow-classifier.ts is the only code
 * that answers "is this Linear issue a launchable task?".
 *
 * Forbidden outside the invariant source and emitBacklogRecord:
 *   - Any inline reimplementation of the epic/parent-filter logic (e.g. filtering
 *     by `.parent`, by label == 'epic', or by child `.type == 'started'`).
 *   - Any call to the deleted `filter_parent_issues` shell function.
 */
import type { GuardSpec } from '../../tools/lib/source-guard.ts';

export const LAUNCHABLE_ISSUE_GUARD: GuardSpec = {
  name: 'launchable-issue',
  invariantDocs: ['docs/invariants/launchable-issue.md'],
  findingNoun: 'launchable-issue predicate site(s) outside isLaunchableIssue',
  suppressionMarker: 'allow-launchable-issue',
  allowlistFile: 'tools/launchable-issue-allowlist.txt',
  invariantPaths: [
    'shared/lib/workflow-classifier.ts',
    'shared/lib/plan-queue-utils.ts',
    'shared/lib/launchable-issue-guard.ts',
  ],
  patterns: [
    {
      name: 'filter-parent-issues-call',
      description: '`filter_parent_issues` — the shell function was deleted; use emitBacklogRecords (TypeScript) or rely on pre-filtered BacklogRecord[] in shell',
      lang: 'both',
      re: /\bfilter_parent_issues\b/,
    },
    {
      name: 'inline-epic-label-filter',
      description: 'Inline `label.*epic` or `epic.*label` check — use hasEpicMarker / isLaunchableIssue from shared/lib/workflow-classifier.ts',
      lang: 'ts',
      re: /labels?\b.*\bepic\b|\bepic\b.*\blabels?\b/i,
    },
    {
      name: 'inline-child-type-filter',
      description: 'Inline child `.type.*started` / `started.*type` filter to block parents — use isLaunchableIssue',
      lang: 'ts',
      re: /\.type\s*===?\s*['"](?:started|unstarted|inprogress|in_progress)['"]|['"](?:started|unstarted|inprogress|in_progress)['"]\s*===?\s*\.type/,
    },
  ],
  remediation: [
    'isLaunchableIssue() (shared/lib/workflow-classifier.ts) is the single predicate for "is this a launchable task?".',
    'Filter epics/containers before they reach the picker by using emitBacklogRecords() in TypeScript,',
    'or reading the pre-filtered BacklogRecord[].blocks / BacklogRecord[].dependsOn arrays in shell.',
  ],
};
