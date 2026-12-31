import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkGuardSource } from '../../tools/lib/source-guard.ts';
import { BEHIND_BASE_GUARD } from './behind-base-guard.ts';

const names = (file: string, source: string) => checkGuardSource(BEHIND_BASE_GUARD, file, source).map((finding) => finding.pattern);

test('behind-base guard catches a private ancestry check against a base ref', () => {
  assert.deepEqual(names('shared/lib/foo.sh', 'git merge-base --is-ancestor origin/auto/integration HEAD'), ['private-base-ancestry']);
  assert.deepEqual(names('tools/foo.ts', "run('git merge-base --is-ancestor origin/main sha');"), ['private-base-ancestry']);
  // Unrelated ancestry questions (is this commit merged?) stay allowed.
  assert.deepEqual(names('shared/lib/foo.sh', 'git merge-base --is-ancestor "$task_branch" "$base_ref"'), []);
});

test('behind-base guard catches private behind counts and GitHub BEHIND conditions', () => {
  // allow-template-curly: test literal of shell command; base ref precedes the range operator,
  // the exact shape of the deleted coding_compare_commit_counts call.
  assert.deepEqual(names('shared/lib/foo.sh', 'git rev-list --left-right --count "${base_ref}...HEAD"'), ['private-behind-count']);
  // allow-template-curly: test literal of shell command; base ref follows the range operator.
  assert.deepEqual(names('shared/lib/foo.sh', 'git rev-list --count "HEAD..origin/${base}"'), ['private-behind-count']);
  assert.deepEqual(names('tools/bar.ts', "if (pr.mergeStateStatus === 'BEHIND') {"), ['github-behind-state']);
  // A plain rev-list --count with no base/integration/origin keyword stays allowed.
  assert.deepEqual(names('shared/lib/foo.sh', 'git rev-list --count "HEAD...other"'), []);
});

test('behind-base guard skips comments, honours suppression and the decision owner', () => {
  assert.deepEqual(names('tools/bar.ts', "// if (pr.mergeStateStatus === 'BEHIND') {"), []);
  assert.deepEqual(
    names('tools/bar.ts', "// allow-behind-base: diagnostics only\nif (pr.mergeStateStatus === 'BEHIND') {"),
    [],
  );
  assert.deepEqual(names('shared/lib/promotion-controller.ts', 'git merge-base --is-ancestor origin/main sha'), []);
});
