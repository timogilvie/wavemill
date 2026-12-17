// allow-review-verdict-source: this file defines the invariant guard.
import type { GuardSpec } from '../../tools/lib/source-guard.ts';

export const REVIEW_VERDICT_SOURCE_GUARD: GuardSpec = {
  name: 'review-verdict-source',
  findingNoun: 'duplicate review verdict source(s)',
  suppressionMarker: 'allow-review-verdict-source',
  allowlistFile: 'tools/review-verdict-source-allowlist.txt',
  invariantPaths: [
    'shared/lib/review-verdict-source-guard.ts',
    'tools/check-' + 'review-verdict-source.ts',
  ],
  invariantDocs: ['docs/invariants/review-verdict-source.md'],
  patterns: [
    {
      name: 'analysis-findings-side-file',
      description: 'review findings must be stored in the head-keyed stage result',
      lang: 'both',
      re: /\.review-analysis-findings\.json/,
    },
    {
      name: 'agent-copied-review-verdict',
      description: 'review gate decisions must use extractReviewOutcome at the current head',
      lang: 'ts',
      re: /\breviewResult\.(?:verdict|exitCode|blockerCount)\b/,
      excludePaths: [
        'tools/review-gate-' + 'remediation-cli.ts',
        'shared/lib/native-agent/workflow-tools/command-tools.ts',
      ],
    },
    {
      name: 'jq-review-verdict-gate',
      description: 'shell must call the shared TypeScript review gate, not inspect verdict fields in jq',
      lang: 'sh',
      re: /jq[^\n]*(?:verdict|blockerCount|exitCode)[^\n]*(?:passes|infraFailure|not_ready|blocker)/,
      scopedPaths: ['shared/lib/'],
    },
  ],
  remediation: [
    'Use the latest source:"tool" review iteration whose headSha matches the review head.',
    'Use review-gate-remediation-cli.ts for readiness and failure classification.',
  ],
};
