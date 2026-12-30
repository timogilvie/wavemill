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

runTool({
  name: 'propose-plan-amendment',
  description: 'Propose paths to add to an approved plan, for the mill to apply and re-approve',
  options: {
    'feature-dir': {
      type: 'string',
      description: 'Feature directory containing plan.md',
    },
    path: {
      type: 'string',
      description: 'File path to add (repeatable)',
      multiple: true,
    },
    reason: {
      type: 'string',
      description: 'Why these paths are needed',
    },
  },
  examples: [
    'npx tsx tools/propose-plan-amendment.ts --feature-dir features/my-task --path tools/foo.ts --reason "needed to wire the guard"',
  ],
  async run({ args }) {
    const featureDir = args['feature-dir'];
    const paths = args.path ?? [];
    const reason = args.reason;

    if (!featureDir) {
      throw new Error('--feature-dir is required');
    }

    if (paths.length === 0) {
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
  },
});
