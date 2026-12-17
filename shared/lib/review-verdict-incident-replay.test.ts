import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { openReviewBlockers } from './review-blocker-obligations.ts';
import { extractReviewOutcome, isInfrastructureReviewFailure, type ReviewArtifacts, type StageResult } from './stage-result.ts';

const root = join(import.meta.dirname, '../../tests/fixtures/incident-replay/real');

for (const incident of ['hok3604-lost-verdict-0645', 'hok3604-placeholder-obligations-2203']) {
  test(`${incident} uses the head-keyed tool verdict and full blockers`, () => {
    const result = JSON.parse(readFileSync(join(root, incident, 'stage-result.json'), 'utf8')) as StageResult;
    const currentHead = (result.artifacts as ReviewArtifacts).reviewHeadSha!;
    const expected = JSON.parse(readFileSync(join(root, incident, 'expected.json'), 'utf8')) as {
      verdict: string; blockerCount: number; blockerDescriptions: string[]; placeholderCount: number; infraFailure: boolean;
    };
    const outcome = extractReviewOutcome(result, currentHead);
    const blockers = openReviewBlockers(result, currentHead);
    assert.equal(extractReviewOutcome(result), null, 'headless reads cannot trust the copied artifact head');
    assert.equal(outcome?.verdict, expected.verdict);
    assert.equal(outcome?.blockerCount, expected.blockerCount);
    assert.equal(isInfrastructureReviewFailure(outcome), expected.infraFailure);
    assert.deepEqual(blockers.map((blocker) => blocker.description), expected.blockerDescriptions);
    assert.equal(blockers.filter((blocker) => blocker.detailsMissing).length, expected.placeholderCount);
  });
}

