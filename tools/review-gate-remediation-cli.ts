/**
 * CLI wrapper for review-gate remediation disposition (HOK-2890).
 * Called from shell monitor paths to decide how to handle review refusals.
 *
 * Usage: npx tsx tools/review-gate-remediation-cli.ts decide --state-dir /path/to/state [--review-model MODEL]
 *        npx tsx tools/review-gate-remediation-cli.ts record-obligations --state-dir /path/to/state
 *
 * `decide` prints the disposition class on stdout: `terminal`, `code-failure`, or `retryable`.
 * `record-obligations` records the blockers the refused review leaves open
 * (HOK-3547, shared/lib/review-blocker-obligations.ts) and prints them as JSON.
 *
 * When `.review-result.json` carries typed `findings[]` (top level or in the
 * review artifacts, HOK-3545), disposition is the categorical switch in
 * decideReviewGateRemediation.
 *
 * Otherwise, disposition comes from the artifact signals: an infra
 * `failureCategory` maps to `retryable`; undismissed blockers on a `not_ready`
 * verdict (or unaccounted prior blockers) map to `code-failure` whether or not
 * the reviewer typed them (HOK-3547); any other refusing verdict maps to
 * `terminal`. A typed decision that would park is upgraded the same way unless
 * a typed `config-error` says otherwise.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import {
  decideReviewGateRemediation,
  dispositionFromReviewArtifactSignals,
  reviewHasActionableBlockers,
  reviewResultFindings,
  unwrapArtifactField,
  type ReviewArtifactSignals,
  type ReviewGateEvidence,
  type ReviewGateFinding,
} from '../shared/lib/review-gate-remediation.ts';
import { recordReviewBlockerObligations } from '../shared/lib/review-blocker-obligations.ts';

interface CliOptions {
  stateDir?: string;
  reviewModel?: string;
}

function parseArgs(): CliOptions {
  const args = process.argv.slice(2);
  const options: CliOptions = {};

  let i = 0;
  while (i < args.length) {
    switch (args[i]) {
      case '--state-dir':
        options.stateDir = args[++i];
        break;
      case '--review-model':
        options.reviewModel = args[++i];
        break;
      default:
        break;
    }
    i++;
  }

  return options;
}

interface ReviewResult extends ReviewArtifactSignals {
  reviewerModel?: string;
  exitCode?: number;
  artifact?: { kind?: string; identity?: string };
}

async function main() {
  const command = process.argv[2];

  if (command !== 'decide' && command !== 'record-obligations') {
    console.error(`Unknown command: ${command}`);
    process.exit(1);
  }

  const options = parseArgs();

  if (!options.stateDir) {
    console.error('--state-dir is required');
    process.exit(1);
  }

  if (command === 'record-obligations') {
    console.log(JSON.stringify(await recordReviewBlockerObligations(options.stateDir)));
    process.exit(0);
  }

  try {
    const reviewResultPath = join(options.stateDir, '.review-result.json');
    let reviewResult: ReviewResult = {};
    let haveReviewResult = false;
    try {
      const content = readFileSync(reviewResultPath, 'utf-8');
      reviewResult = JSON.parse(content);
      haveReviewResult = true;
    } catch {
      // Review result may not exist yet.
    }

    const scopeStopPath = join(options.stateDir, '.review-scope-stop.json');
    let scopeStop: { findings?: ReviewGateFinding[] } = {};
    let haveScopeStop = false;
    try {
      const content = readFileSync(scopeStopPath, 'utf-8');
      scopeStop = JSON.parse(content);
      haveScopeStop = true;
    } catch {
      // Scope stop may not exist (D7a producer not yet landed).
    }

    const typedFindings: ReviewGateFinding[] = [
      ...reviewResultFindings(reviewResult),
      ...(scopeStop.findings || []),
    ].filter((f) => f && f.category && f.message);

    if (typedFindings.length > 0) {
      const verdict = unwrapArtifactField(reviewResult, 'verdict');
      const failureCategory = unwrapArtifactField(reviewResult, 'failureCategory');
      const evidence: ReviewGateEvidence = {
        stage: 'review',
        stateDir: options.stateDir,
        headSha: process.env.HEAD_SHA || 'unknown',
        reviewerModel: options.reviewModel || reviewResult.reviewerModel,
        verdict,
        findings: typedFindings,
        artifact: {
          kind: 'review-result',
          identity:
            reviewResult.artifact?.identity ||
            `${failureCategory || verdict || 'review'}-${process.env.HEAD_SHA || 'unknown'}`,
        },
      };

      const decision = decideReviewGateRemediation(evidence);
      const parkedOverFixableBlockers = decision.disposition === 'terminal'
        && !typedFindings.some((f) => f.category === 'config-error')
        && failureCategory === ''
        && reviewHasActionableBlockers(reviewResult);
      console.log(parkedOverFixableBlockers ? 'code-failure' : decision.disposition);
      process.exit(0);
    }

    // No typed findings: fall back to the pre-HOK-2890 artifact-signal split.
    // Only possible when at least the review artifact exists; without any
    // artifact we have no evidence to classify from, which is the "no
    // refusal" case the caller should not have invoked us for.
    if (!haveReviewResult && !haveScopeStop) {
      console.error('No review-result.json or review-scope-stop.json to classify');
      process.exit(1);
    }

    console.log(dispositionFromReviewArtifactSignals(reviewResult));
    process.exit(0);
  } catch (error) {
    console.error('Error:', error instanceof Error ? error.message : error);
    process.exit(1);
  }
}

main();
