#!/usr/bin/env -S npx tsx
import { rerouteRefusedPlanner } from '../shared/lib/planner-launch-reroute.ts';
import { runTool } from '../shared/lib/tool-runner.ts';
runTool({ name: 'reroute-refused-planner', description: 'Re-ask Hokusai for a refused planner.', options: {
  issue: { type: 'string', description: 'Task issue id.' }, 'feature-dir': { type: 'string', description: 'Task feature directory.' }, 'repo-dir': { type: 'string', description: 'Repository directory.' }, model: { type: 'string', description: 'Refused planner model.' }, reason: { type: 'string', description: 'Refusal reason.' }, json: { type: 'boolean', description: 'Emit JSON.' },
}, async run({ args }) {
  const issue = (args.issue as string | undefined)?.trim(); const featureDir = (args['feature-dir'] as string | undefined)?.trim(); const model = (args.model as string | undefined)?.trim(); const reason = (args.reason as string | undefined)?.trim();
  if (!issue || !featureDir || !model || !reason) throw new Error('--issue, --feature-dir, --model, and --reason are required');
  console.log(JSON.stringify(await rerouteRefusedPlanner({ repoDir: (args['repo-dir'] as string | undefined) || process.cwd(), featureDir, issue, refusedModels: [model], refusal: { reason } })));
} });
