#!/usr/bin/env -S npx tsx
/**
 * Preflight guard (HOK-3811): prevent raw writes to .post-expansion-route.json
 * that would silently drop operator overrides from the route record.
 *
 * Usage: npx tsx tools/check-stage-route-handoff.ts [repoRoot]
 */
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runGuardCli } from './lib/source-guard.ts';
import { STAGE_ROUTE_HANDOFF_GUARD } from '../shared/lib/stage-route-handoff-guard.ts';
import { exitOnHelp } from '../shared/lib/tool-runner.ts';

exitOnHelp(
  'Usage: npx tsx tools/check-stage-route-handoff.ts [repoRoot]\n' +
  'Checks that .post-expansion-route.json is only written via writeExpandedRouteCarryingOverrides.',
);

const __filename = fileURLToPath(import.meta.url);
const defaultRepoRoot = join(dirname(__filename), '..');

if (process.argv[1] === __filename) {
  runGuardCli(STAGE_ROUTE_HANDOFF_GUARD, process.argv[2] ?? defaultRepoRoot);
}
