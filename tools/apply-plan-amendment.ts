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

runTool({
  name: 'apply-plan-amendment',
  description: "Apply a pending plan amendment proposal to a feature's plan.md",
  options: {
    'feature-dir': {
      type: 'string',
      description: 'Feature directory containing plan.md',
    },
  },
  examples: ['npx tsx tools/apply-plan-amendment.ts --feature-dir features/my-task'],
  async run({ args }) {
    const featureDir = args['feature-dir'];

    if (!featureDir) {
      throw new Error('--feature-dir is required');
    }

    const result = await applyPlanAmendment(featureDir);

    // Explicit `=== true` (not bare truthiness): this repo's tsconfig.static.json
    // runs with strictNullChecks off, under which bare-property narrowing of a
    // boolean-literal discriminant doesn't narrow the union.
    if (result.applied === true) {
      console.log(
        JSON.stringify({
          applied: true,
          paths: result.paths,
          reason: result.reason,
          message: `Amendment applied: ${result.paths.length} path(s) added to ${featureDir}/plan.md`,
        })
      );
      return;
    }

    // No proposal or other non-fatal issue — not an error for the monitor
    console.log(
      JSON.stringify({
        applied: false,
        reason: result.error,
      })
    );
  },
});
