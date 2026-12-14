#!/usr/bin/env -S npx tsx
/** Resolve the attempt identity for a just-launched stage-owned agent. */

import { readLatestStageLaunchForBinding, type ExecutionStage } from '../shared/lib/session-ownership.ts';
import { runTool } from '../shared/lib/tool-runner.ts';

const stages = new Set<ExecutionStage>([
  'planning', 'coding', 'review', 'ready-remediation', 'conflict-resolution', 'ci-fix',
]);

runTool({
  name: 'stage-launch-attempt-ref',
  description: 'Read the attempt ref for a newly launched stage-owned agent.',
  options: {
    'state-dir': { type: 'string', description: 'Task feature state directory' },
    stage: { type: 'string', description: 'Execution stage or owned sub-stage' },
    'launched-after': { type: 'string', description: 'ISO timestamp before the launch began' },
    'timeout-ms': { type: 'string', description: 'Maximum wait for launch ownership in milliseconds (default 8000)' },
  },
  async run({ args }) {
    const stateDir = args['state-dir']?.trim() ?? '';
    const stage = args.stage?.trim() as ExecutionStage | undefined;
    const launchedAfter = Date.parse(args['launched-after'] ?? '');
    const parsedTimeout = Number(args['timeout-ms']);
    const timeoutMs = args['timeout-ms'] && Number.isFinite(parsedTimeout) ? Math.max(0, parsedTimeout) : 8000;
    if (!stateDir || !stage || !stages.has(stage) || !Number.isFinite(launchedAfter)) {
      throw new Error('--state-dir, a valid --stage and --launched-after are required');
    }

    const deadline = Date.now() + timeoutMs;
    do {
      const row = readLatestStageLaunchForBinding(stateDir, stage);
      if (row?.attemptRef && Date.parse(row.launchedAt) >= launchedAfter) {
        console.log(JSON.stringify(row.attemptRef));
        return;
      }
      if (Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100));
    } while (Date.now() < deadline);
    console.log('');
  },
});
