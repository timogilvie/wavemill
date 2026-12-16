import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { openReviewBlockers } from './review-blocker-obligations.ts';
import { extractReviewOutcome, reviewOutcomePassesReadyGate, type StageResult } from './stage-result.ts';

const fixtureDir = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'tests/fixtures/incident-replay/real/hok3654-scope-obligation-survives-refusal');
const fixture = JSON.parse(readFileSync(join(fixtureDir, 'stage-result.json'), 'utf8')) as StageResult;
const expected = JSON.parse(readFileSync(join(fixtureDir, 'expected.json'), 'utf8')) as { scopeObligationCount: number; readyGatePassesAtFinalHead: boolean };

describe('HOK-3654 blocker-obligation replay', () => {
  it('excludes the refusal-head scope finding and passes the clean final head', () => {
    const refusalHead = fixture.artifacts!.reviewIterations![0].headSha;
    const refusalObligations = openReviewBlockers(fixture, refusalHead);
    assert.equal(refusalObligations.length, expected.scopeObligationCount);
    assert.deepEqual(refusalObligations, [], 'the legacy scope blocker must not become an obligation at its own head');
    const finalHead = fixture.artifacts!.reviewHeadSha;
    const finalOutcome = extractReviewOutcome(fixture, finalHead);
    assert.equal(reviewOutcomePassesReadyGate(finalOutcome), expected.readyGatePassesAtFinalHead);
  });
});
