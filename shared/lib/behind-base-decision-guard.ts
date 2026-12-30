/**
 * Guard: one behind-base decision (HOK-3796).
 *
 * All task PRs contain their base before merge-ready through a single decision
 * point in `promotion-controller.ts`: the `isAncestor` check folded into
 * `updateBranchWithBase`. No duplicate logic, threshold-based detection, or
 * commit-count comparisons exist elsewhere.
 */
import { GuardSpec } from './source-guard.ts';

export const behindBaseDecisionGuard: GuardSpec = {
  name: 'behind-base-decision',
  findingNoun: 'duplicate behind-base decision logic',
  suppressionMarker: 'allow-behind-base-decision',
  allowlistFile: 'tools/behind-base-decision-allowlist.txt',
  patterns: [
    {
      description: 'BEHIND_BASE_THRESHOLD_COMMITS constant (deleted in HOK-3796)',
      pattern: /\bBEHIND_BASE_THRESHOLD_COMMITS\b/,
    },
    {
      description: 'coding_compare_commit_counts function (deleted in HOK-3796)',
      pattern: /\bcoding_compare_commit_counts\b/,
    },
    {
      description: 'measureBranchBaseDistance function (deleted in HOK-3796)',
      pattern: /\bmeasureBranchBaseDistance\b/,
    },
    {
      description: 'BranchBaseDistance interface (deleted in HOK-3796)',
      pattern: /\bBranchBaseDistance\b/,
    },
    {
      description: 'rev-list --left-right --count (private comparator, deleted in HOK-3796)',
      pattern: /rev-list\s+--left-right\s+--count/,
    },
    {
      description: 'isRemoteIntegrationAncestorOfPrHead function (deleted in HOK-3796, use isAncestor)',
      pattern: /function\s+isRemoteIntegrationAncestorOfPrHead\s*\(/,
    },
  ],
  invariantPaths: [
    'shared/lib/promotion-controller.ts',
    'shared/lib/behind-base-decision-guard.ts',
    'tools/check-behind-base-decision.ts',
  ],
  invariantDocs: [
    'docs/invariants/behind-base-decision.md',
  ],
  remediation: [
    'The only behind-base decision implementation is in promotion-controller.ts: isAncestor() folded into updateBranchWithBase().',
    'All task PRs are checked via monitor_open_pr_base_refresh_tick() on each interval-gated tick.',
  ],
};
