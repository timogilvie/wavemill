// allow-pre-publish-ci-check: this is the invariant definition.
/**
 * Preflight guard (HOK-3787): exactly one production site calls
 * `tests/run-ci-required.sh` as a pre-publish decision — `tools/publish-stage-head.ts`.
 *
 * A second call in the monitor, the common shell library, or any other tool
 * would create a second publish-decision site, letting the invariant "one
 * check at the seam" erode silently. The guard scans production code (not
 * tests/ or docs/) and fails on any reference to `run-ci-required.sh` outside
 * the seam.
 *
 * See docs/invariants/head-publication.md (Pre-publish CI check section).
 */
import type { GuardSpec } from '../../tools/lib/source-guard.ts';

export const PRE_PUBLISH_CI_CHECK_GUARD: GuardSpec = {
  name: 'pre-publish-ci-check',
  invariantDocs: ['docs/invariants/head-publication.md'],
  findingNoun: 'pre-publish CI check invocation(s) outside the one seam',
  suppressionMarker: 'allow-pre-publish-ci-check',
  allowlistFile: 'tools/pre-publish-ci-check-allowlist.txt',
  invariantPaths: [
    'tools/publish-stage-head.ts', // install-paths: allow invariantPaths list, not an argv target
    'shared/lib/pre-publish-ci-check-guard.ts',
  ],
  excludedPrefixes: [
    // The script itself and all test fixtures legitimately reference it.
    'tests/',
    // Human-facing documentation is not a publish-decision site.
    'docs/',
    // Non-production paths.
    'features/',
    '.wavemill/',
    'node_modules/',
    'worktrees/',
    'spike/',
    '.git/',
    'shared/validators/',
    'skills/',
    'commands/',
    '.claude/',
  ],
  patterns: [
    {
      name: 'run-ci-required-outside-seam',
      description:
        'tests/run-ci-required.sh called outside the one publish seam (tools/publish-stage-head.ts) — a second call creates a second publish-decision site (HOK-3787)',
      lang: 'both',
      re: /\brun-ci-required\.sh\b/,
    },
  ],
  remediation: [
    'The pre-publish CI check for remediation heads runs only inside',
    'tools/publish-stage-head.ts (HOK-3787). A second invocation of',
    'tests/run-ci-required.sh in production code is a second publish-decision site.',
    'Suppress one justified call with  allow-pre-publish-ci-check: <reason>',
    'on the same line, or add an entry to tools/pre-publish-ci-check-allowlist.txt.',
  ],
};
