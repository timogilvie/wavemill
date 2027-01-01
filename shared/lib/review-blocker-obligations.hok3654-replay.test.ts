import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { openReviewBlockers } from './review-blocker-obligations.ts';
import { extractReviewOutcome, reviewOutcomePassesReadyGate, writeStageResult, type StageResult } from './stage-result.ts';

const fixtureDir = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'tests/fixtures/incident-replay/real/hok3654-scope-obligation-survives-refusal');
const fixture = JSON.parse(readFileSync(join(fixtureDir, 'stage-result.json'), 'utf8')) as StageResult;
const expected = JSON.parse(readFileSync(join(fixtureDir, 'expected.json'), 'utf8')) as {
  scopeObligationCount: number;
  readyGatePassesAtFinalHead: boolean;
  historicalAttempt: {
    obligation: { id: string; location: string; category: string; description: string };
    resolution: unknown;
  };
};

describe('HOK-3654 blocker-obligation replay', () => {
  it('excludes the scope blocker on tool iteration 6 at the refusal head', () => {
    const refusalIteration = fixture.artifacts!.reviewIterations!.find((entry) => entry.iteration === 6)!;
    const refusalHead = refusalIteration.headSha!;
    assert.ok(refusalHead.startsWith('24b10823'));
    const refusalObligations = openReviewBlockers(fixture, refusalHead);
    assert.equal(refusalObligations.length, expected.scopeObligationCount);
    assert.deepEqual(refusalObligations, [], 'the legacy scope blocker must not become an obligation at its own head');
  });

  it('passes tool iteration 9 at the final head with the ledger derived from iteration 6', () => {
    const refusalIteration = fixture.artifacts!.reviewIterations!.find((entry) => entry.iteration === 6)!;
    const refusalObligations = openReviewBlockers(fixture, refusalIteration.headSha!);
    const finalIteration = fixture.artifacts!.reviewIterations!.find((entry) => entry.iteration === 9)!;
    const finalHead = finalIteration.headSha!;
    assert.ok(finalHead.startsWith('4a94e500'));
    assert.equal(finalHead, fixture.artifacts!.reviewHeadSha);
    const finalOutcome = extractReviewOutcome(fixture, finalHead);
    assert.equal(reviewOutcomePassesReadyGate({ ...finalOutcome!, priorBlockers: refusalObligations }), expected.readyGatePassesAtFinalHead);
  });

  it('rejects the incident malformed resolution when submitted as a tool account', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'hok3654-review-write-'));
    try {
      const finalIteration = fixture.artifacts!.reviewIterations!.find((entry) => entry.iteration === 9)!;
      const attemptedWrite = {
        ...fixture,
        artifacts: {
          ...fixture.artifacts!,
          reviewIterations: [{
            ...finalIteration,
            priorBlockers: [expected.historicalAttempt.obligation],
            blockerAccounts: [expected.historicalAttempt.resolution],
          }],
        },
      } as StageResult;
      await assert.rejects(writeStageResult(dir, attemptedWrite), /Invalid stage result: .*blockerAccounts/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
