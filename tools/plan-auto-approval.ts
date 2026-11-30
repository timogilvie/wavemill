#!/usr/bin/env -S npx tsx
/**
 * Print the automatic plan-approval decision for one feature dir (HOK-3471).
 *
 * Called by the monitor after the inputs-before-approval gate passed. Prints
 * one JSON decision line and exits 0 for any decision; a non-zero exit is an
 * internal error, which the monitor treats as "no approval". Read-only.
 */
import { resolve } from 'node:path';
import { decidePlanAutoApproval, readPlanAutoApprovalInput } from '../shared/lib/plan-auto-approval.ts';
import { runTool } from '../shared/lib/tool-runner.ts';

runTool({
  name: 'plan-auto-approval',
  description: 'Decide whether the mill may approve a low-risk plan itself (read-only; prints decision JSON).',
  options: {
    'feature-dir': { type: 'string', description: 'Task feature dir holding plan.md, the packet and .plan-packet-hash' },
    'repo-dir': { type: 'string', description: 'Repository whose config and tracked files are read (default: cwd)' },
  },
  examples: ['npx tsx tools/plan-auto-approval.ts --feature-dir features/my-task --repo-dir .'],
  async run({ args }) {
    const featureDir = args['feature-dir'];
    if (!featureDir) throw new Error('--feature-dir is required');
    const repoDir = resolve(args['repo-dir'] || process.cwd());
    // The monitor only calls this after ensure_task_inputs_ready passed.
    const input = readPlanAutoApprovalInput(resolve(featureDir), { repoDir, inputsReady: true });
    console.log(JSON.stringify(decidePlanAutoApproval(input)));
  },
});
