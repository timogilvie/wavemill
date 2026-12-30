/**
 * Apply a pending plan amendment
 *
 * Usage: npx tsx tools/apply-plan-amendment.ts --feature-dir <dir>
 *
 * Reads .plan-amendment-proposal.json, appends its paths to plan.md's file list,
 * and archives the proposal. Called by the monitor when a pending amendment is detected.
 *
 * Returns exit 0 even if no proposal is pending (the monitor treats non-zero as a failure).
 *
 * @module tools/apply-plan-amendment
 */

import { applyPlanAmendment } from '../shared/lib/plan-amendment.ts';
import { runTool } from '../shared/lib/tool-runner.ts';

interface Args {
  'feature-dir': string;
}

async function main(args: Args): Promise<void> {
  const { 'feature-dir': featureDir } = args;

  if (!featureDir) {
    throw new Error('--feature-dir is required');
  }

  const result = await applyPlanAmendment(featureDir);

  if (!result.applied) {
    // No proposal or other non-fatal issue — not an error for the monitor
    console.log(
      JSON.stringify({
        applied: false,
        reason: result.error,
      })
    );
    return;
  }

  console.log(
    JSON.stringify({
      applied: true,
      paths: result.paths,
      reason: result.reason,
      message: `Amendment applied: ${result.paths.length} path(s) added to ${featureDir}/plan.md`,
    })
  );
}

runTool<Args>(main);
