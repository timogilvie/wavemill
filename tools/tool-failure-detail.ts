#!/usr/bin/env -S npx tsx
/**
 * tool-failure-detail — shell bridge to shared/lib/tool-failure-detail.ts
 * (HOK-3769). Reads a failed tool's captured output, keeps its bounded,
 * redacted tail at features/<slug>/.tool-failure-<tool>.log, and prints the
 * error line the failure envelope records as its `detail`.
 */
import { readFileSync } from 'node:fs';
import { runTool } from '../shared/lib/tool-runner.ts';
import { toolFailureDetailLine, writeToolFailureLog } from '../shared/lib/tool-failure-detail.ts';

runTool({
  name: 'tool-failure-detail',
  description: "Keep a failed tool's output tail under the feature dir and print its error line",
  options: {
    'feature-dir': { type: 'string', description: 'Feature dir that receives .tool-failure-<tool>.log' },
    tool: { type: 'string', description: 'Failed tool name (log file suffix)' },
  },
  positional: {
    name: 'output-file',
    description: "File holding the failed tool's captured stderr/stdout",
    required: true,
  },
  examples: [
    'npx tsx tools/tool-failure-detail.ts --feature-dir features/my-task --tool stamp-pr-route /tmp/stamp.err',
  ],
  run({ args, positional }) {
    const text = readFileSync(positional[0], 'utf8');
    if (args['feature-dir'] && args.tool) writeToolFailureLog(args['feature-dir'], args.tool, text);
    console.log(toolFailureDetailLine(text));
  },
});
