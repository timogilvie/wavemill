/**
 * Propose a plan amendment
 *
 * Usage: npx tsx tools/propose-plan-amendment.ts --feature-dir <dir> --path <p> [--path <p> ...] --reason "<text>"
 *
 * Writes a .plan-amendment-proposal.json file with the proposed paths and reason.
 * Called by the coding agent when a review scope-stop remediation needs to widen the plan.
 *
 * @module tools/propose-plan-amendment
 */

import { writePlanAmendmentProposal } from '../shared/lib/plan-amendment.ts';
import { runTool } from '../shared/lib/tool-runner.ts';

interface Args {
  'feature-dir': string;
  path: string[];
  reason: string;
}

async function main(args: Args): Promise<void> {
  const { 'feature-dir': featureDir, path: paths, reason } = args;

  if (!featureDir) {
    throw new Error('--feature-dir is required');
  }

  if (!paths || paths.length === 0) {
    throw new Error('At least one --path is required');
  }

  if (!reason) {
    throw new Error('--reason is required');
  }

  await writePlanAmendmentProposal(featureDir, paths, reason);
  console.log(
    JSON.stringify({
      success: true,
      paths,
      reason,
      message: `Plan amendment proposal written to ${featureDir}/.plan-amendment-proposal.json`,
    })
  );
}

runTool<Args>(main);
