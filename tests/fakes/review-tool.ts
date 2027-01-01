/** Write the synthetic model's verdict through the real review tool seam. */
import { setTimeout } from 'node:timers/promises';
import {
  appendToolReviewIterationToFeatureDir,
  bindStageAttempt,
  readStageResult,
  type ReviewIterationRecord,
} from '../../shared/lib/stage-result.ts';
import { readLatestStageLaunchForBinding } from '../../shared/lib/session-ownership.ts';
import { readReviewBlockerObligations } from '../../shared/lib/review-blocker-obligations.ts';

const [featureDir, headSha, verdict = 'ready', findings = '[]', accounts, failureCategory, reviewToolError] = process.argv.slice(2);
if (!featureDir || !headSha || (verdict !== 'ready' && verdict !== 'not_ready' && verdict !== 'error')) {
  throw new Error('Expected feature directory, reviewed head, and a review verdict');
}

// Recovery starts the pane just before publishing its new running result.
// Wait for that attempt so an early fake cannot write to the refused attempt.
let stage = await readStageResult({ featureDir, stage: 'review' });
for (let poll = 0; stage?.status !== 'running' && poll < 300; poll++) {
  await setTimeout(100);
  stage = await readStageResult({ featureDir, stage: 'review' });
}
if (stage?.status !== 'running') throw new Error('Fake reviewer has no running stage result');

const attemptRef = stage.attemptRef ?? readLatestStageLaunchForBinding(featureDir, 'review')?.attemptRef;
if (!attemptRef) throw new Error('Fake review attempt identity missing');
await bindStageAttempt(featureDir, 'review', attemptRef);
const priorBlockers = readReviewBlockerObligations(featureDir);
const iteration: ReviewIterationRecord = {
  iteration: 1, // The stage-result writer assigns the iteration number.
  headSha,
  verdict,
  findings: JSON.parse(findings),
  recordedAt: new Date().toISOString(),
  priorBlockers,
  ...(verdict === 'error' ? { failureCategory, reviewToolError } : {
    blockerAccounts: accounts ? JSON.parse(accounts) : priorBlockers.map(({ id }) => ({
      id, status: 'fixed', evidence: 'Verified resolved on the current task head.',
    })),
  }),
};
await appendToolReviewIterationToFeatureDir(featureDir, iteration, attemptRef);
