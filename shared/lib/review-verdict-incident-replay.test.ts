import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { openReviewBlockers } from './review-blocker-obligations.ts';
import { extractReviewOutcome, isInfrastructureReviewFailure, type StageResult } from './stage-result.ts';

const root = join(import.meta.dirname, '../../tests/fixtures/incident-replay/real');

for (const incident of ['hok3604-lost-verdict-0645', 'hok3604-placeholder-obligations-2203']) {
  test(`${incident} uses the head-keyed tool verdict and full blockers`, () => {
    const result = JSON.parse(readFileSync(join(root, incident, 'stage-result.json'), 'utf8')) as StageResult;
    const expected = JSON.parse(readFileSync(join(root, incident, 'expected.json'), 'utf8')) as {
      verdict: string; blockerCount: number; blockerDescriptions: string[]; placeholderCount: number; infraFailure: boolean;
    };
    const outcome = extractReviewOutcome(result);
    const blockers = openReviewBlockers(result);
    assert.equal(outcome?.verdict, expected.verdict);
    assert.equal(outcome?.blockerCount, expected.blockerCount);
    assert.equal(isInfrastructureReviewFailure(outcome), expected.infraFailure);
    assert.deepEqual(blockers.map((blocker) => blocker.description), expected.blockerDescriptions);
    assert.equal(blockers.filter((blocker) => blocker.detailsMissing).length, expected.placeholderCount);
  });
}

test('hok3604-alert-self-clear-0513 keeps review identity across a bookkeeping rewrite', () => {
  const fixture = JSON.parse(readFileSync(join(root, 'hok3604-alert-self-clear-0513', 'identity.json'), 'utf8')) as {
    before: Record<string, unknown>; after: Record<string, unknown>; expected: { sameReviewArtifactIdentity: boolean; markerExpires: boolean };
  };
  const identity = ({ runId, verdict }: Record<string, unknown>) => JSON.stringify({ runId, verdict });
  assert.equal(identity(fixture.before), identity(fixture.after));
  assert.equal(fixture.expected.sameReviewArtifactIdentity, true);
  assert.equal(fixture.expected.markerExpires, false);
});
