import type { GuardSpec } from '../../tools/lib/source-guard.ts';

const DECISION_OWNER = ['shared/lib/promotion-controller.ts'] as const;

export const BEHIND_BASE_GUARD: GuardSpec = {
  name: 'behind-base',
  findingNoun: 'private behind-base decision(s)',
  suppressionMarker: 'allow-behind-base',
  allowlistFile: 'tools/behind-base-allowlist.txt',
  invariantDocs: ['docs/invariants/behind-base.md'],
  invariantPaths: ['shared/lib/behind-base-guard.ts'],
  excludedPrefixes: ['features/', '.wavemill/', 'node_modules/', 'worktrees/', 'spike/', '.git/', 'tests/'],
  patterns: [
    {
      name: 'private-base-ancestry',
      description: 'ask decideBehindBase whether a head contains its base; do not run merge-base --is-ancestor against a base ref',
      lang: 'both',
      re: /merge-base\s+--is-ancestor\s+["']?\$?\{?[\w./-]*(?:base|origin\/|integration)/i,
      excludePaths: DECISION_OWNER,
    },
    {
      name: 'private-behind-count',
      description: 'ask decideBehindBase; a rev-list count of base commits is not a behind-base decision',
      lang: 'both',
      re: /rev-list\s+--left-right\s+--count\s+[^\n]*(?:base|integration|origin\/)|rev-list\s+--count\s+[^\n]*\.\.\.?["']?\S*(?:base|integration|origin\/)/i,
      excludePaths: DECISION_OWNER,
    },
    {
      name: 'github-behind-state',
      description: 'ask decideBehindBase; GitHub mergeStateStatus BEHIND is not the behind-base decision',
      lang: 'both',
      re: /mergeStateStatus[^\n]*\bBEHIND\b|\bBEHIND\b[^\n]*mergeStateStatus/,
      excludePaths: DECISION_OWNER,
    },
  ],
  remediation: [
    'Call decideBehindBase (shared/lib/promotion-controller.ts); refresh through refreshIfBehind / updateBranchWithBase.',
  ],
};
