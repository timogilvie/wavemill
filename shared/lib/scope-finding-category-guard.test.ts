import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkGuardSource, formatGuardResult, runSourceGuard } from '../../tools/lib/source-guard.ts';
import { SCOPE_FINDING_CATEGORY_GUARD } from './scope-finding-category-guard.ts';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const patternsOf = (file: string, source: string) => checkGuardSource(SCOPE_FINDING_CATEGORY_GUARD, file, source).map((finding) => finding.pattern);

describe('scope-finding-category guard', () => {
  it('flags hardcoded categories and accepts imported shared values', () => {
    assert.deepEqual(patternsOf('shared/lib/example.ts', "category: 'review-scope'\n"), ['blocker-review-scope-category-literal']);
    assert.deepEqual(patternsOf('shared/lib/example.sh', 'jq category == "scope-violation"\n'), ['exact-scope-violation-literal']);
    assert.deepEqual(patternsOf('shared/lib/example.ts', 'category: REVIEW_SCOPE_VIOLATION_CATEGORY\n'), []);
  });

  it('honours suppression and passes against the repository', () => {
    assert.deepEqual(patternsOf('shared/lib/example.ts', "category: 'review-scope' // allow-scope-finding-category: warning only\n"), []);
    const result = runSourceGuard(SCOPE_FINDING_CATEGORY_GUARD, repoRoot);
    assert.deepEqual(result.findings, [], formatGuardResult(SCOPE_FINDING_CATEGORY_GUARD, result));
  });
});
