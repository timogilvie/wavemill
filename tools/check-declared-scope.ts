#!/usr/bin/env -S npx tsx
import { resolve } from 'node:path';
import { runTool } from '../shared/lib/tool-runner.ts';
import { assessDeclaredScope } from '../shared/lib/task-contract.ts';

runTool({
  name: 'check-declared-scope',
  description:
    'Check that a task declares the files it will touch (a "## Files to Modify" or Key Files list '
    + 'in plan.md or the task packet), so the review scope guard has a declared scope. '
    + 'Exit codes: 0 declared, 1 missing (Scope In prose alone does not count).',
  options: {
    'feature-dir': { type: 'string', description: 'Task feature directory (required)' },
    json: { type: 'boolean', description: 'Emit machine-readable JSON' },
  },
  examples: [
    'npx tsx tools/check-declared-scope.ts --feature-dir features/my-task',
    'npx tsx tools/check-declared-scope.ts --feature-dir features/my-task --json',
  ],
  async run({ args }) {
    const featureDir = args['feature-dir'] as string | undefined;
    if (!featureDir) {
      console.error('check-declared-scope: --feature-dir is required');
      process.exit(2);
    }
    const result = assessDeclaredScope(resolve(featureDir));
    if (args.json) {
      console.log(JSON.stringify(result, null, 2));
    } else if (result.ok) {
      console.log(`Declared scope: ${result.paths.length} path(s) from ${result.source}`);
    } else {
      console.log(`Declared scope missing: ${result.reason}`);
    }
    process.exit(result.ok ? 0 : 1);
  },
});
