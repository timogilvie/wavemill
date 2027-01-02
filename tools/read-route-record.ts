#!/usr/bin/env -S npx tsx
/**
 * CLI for readRecordedStageModel (HOK-3811). Exposes the route-record reader
 * to shell as `route_record_executed_model` via `wavemill_run_tool`.
 *
 * Usage: npx tsx tools/read-route-record.ts <featureDir> <role>
 * Prints the executed model on stdout (empty string if record absent).
 * Exits non-zero on malformed JSON or inconsistent record.
 */
import { runTool } from '../shared/lib/tool-runner.ts';
import { readRecordedStageModel } from '../shared/lib/route-artifact.ts';
import type { RouteStageRole } from '../shared/lib/route-override-record.ts';

const VALID_ROLES = new Set<string>(['planner', 'coder', 'reviewer']);

await runTool({
  name: 'read-route-record',
  description: 'Read the executed model for a stage role from the route-record artifact',
  positional: { name: 'feature-dir role', description: 'Feature directory path and stage role (planner|coder|reviewer)', multiple: true, required: true },
  options: {},
  async run({ positional }) {
    const featureDir = positional[0];
    const role = positional[1];
    if (!featureDir) throw new Error('feature-dir is required');
    if (!role || !VALID_ROLES.has(role)) throw new Error('role must be planner, coder, or reviewer');
    const result = readRecordedStageModel(featureDir, role as RouteStageRole);
    if (result === null) {
      process.stdout.write('');
    } else {
      process.stdout.write(result.model);
    }
  },
});
