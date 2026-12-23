/**
 * Preflight guard for the one-related-test-budget invariant (HOK-3687):
 * `tools/related-tests/select-core.ts` alone decides which related tests run
 * locally and which are deferred to PR CI.
 *
 * Forbidden outside the selector:
 *   - filtering selected rows by their relation reason (`ts-dep`, `shell-dep`,
 *     `shell-fn`, ...), the shape of the deleted run-related.sh ceiling;
 *   - the deleted count cap `maxLocalTests` (the budget is `maxLocalCiSeconds`).
 */
import type { GuardSpec } from '../../tools/lib/source-guard.ts';

const RELATION = String.raw`(?:ts-dep|shell-dep|shell-fn|changed-test|changed-journey|mill-core-smoke|mill-core-all)\b`;

export const RELATED_TEST_SELECTOR_GUARD: GuardSpec = {
  name: 'related-test-selector',
  invariantDocs: ['docs/invariants/related-test-selector.md'],
  findingNoun: 'related-test selection cap(s) outside the selector',
  suppressionMarker: 'allow-related-test-selector',
  allowlistFile: 'tools/related-test-selector-allowlist.txt',
  invariantPaths: [
    'tools/related-tests/select-core.ts', // install-paths: allow invariantPaths list, not an argv target
    'shared/lib/related-test-selector-guard.ts',
  ],
  patterns: [
    {
      name: 'reason-kind-filter',
      description: 'A selected row filtered by its relation reason — the local budget belongs to select-core.ts; run the plan it returns',
      lang: 'both',
      re: new RegExp(String.raw`\breason\b.*(?:[!=]=|=~|startsWith\s*\().*['"]?${RELATION}|['"]?${RELATION}['"]?\s*[!=]=.*\breason\b`),
    },
    {
      name: 'max-local-tests',
      description: '`maxLocalTests` — the count cap was deleted; the selector bounds the plan by `maxLocalCiSeconds`',
      lang: 'both',
      re: /\bmaxLocalTests\b/,
    },
  ],
  remediation: [
    'tools/related-tests/select-core.ts returns the local plan already bounded by',
    'getRelatedTestsConfig().maxLocalCiSeconds, with deferred rows in `deferred`.',
    'Runners print its `deferralNotice` and run `tests` as given.',
  ],
};
