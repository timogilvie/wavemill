/** One scope-guard category and predicate (HOK-3694). */
import type { GuardSpec } from '../../tools/lib/source-guard.ts';

export const SCOPE_FINDING_CATEGORY_GUARD: GuardSpec = {
  name: 'scope-finding-category',
  findingNoun: 'duplicated scope-finding category literals',
  invariantDocs: ['docs/invariants/scope-stop-record.md'],
  suppressionMarker: 'allow-scope-finding-category',
  allowlistFile: 'tools/scope-finding-category-allowlist.txt',
  invariantPaths: [
    'shared/lib/scope-finding-category-guard.ts',
    'shared/lib/review-scope-guard.ts',
    'tools/check-scope-finding-category.ts', // install-paths: allow invariantPaths list, not an argv target
  ],
  patterns: [
    {
      name: 'exact-scope-violation-literal',
      lang: 'both',
      re: /(['"])scope-violation\1/,
      description: 'Use REVIEW_SCOPE_VIOLATION_CATEGORY / isScopeGuardFinding from review-scope-guard.ts.',
    },
    {
      name: 'blocker-review-scope-category-literal',
      lang: 'both',
      re: /category:\s*(['"])review-scope\1/,
      description: 'Use the shared scope blocker category; review-scope is reserved for unverifiable warnings.',
    },
  ],
  remediation: [
    'There is one scope-refusal category, REVIEW_SCOPE_VIOLATION_CATEGORY, and one predicate, isScopeGuardFinding.',
    'Import them from shared/lib/review-scope-guard.ts; review-scope is reserved for warning findings.',
  ],
};
