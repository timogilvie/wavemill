#!/usr/bin/env -S npx tsx
/**
 * Preflight guard (HOK-3774): fail when INT/TERM trap handlers on the monitor
 * do not exit (would leave monitor running forever).
 *
 * Usage: npx tsx tools/check-monitor-stop-contract.ts [repoRoot]
 */
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runGuardCli } from './lib/source-guard.ts';
import { MONITOR_STOP_GUARD } from '../shared/lib/monitor-stop-guard.ts';

const __filename = fileURLToPath(import.meta.url);
const defaultRepoRoot = join(dirname(__filename), '..');

if (process.argv[1] === __filename) {
  runGuardCli(MONITOR_STOP_GUARD, process.argv[2] ?? defaultRepoRoot);
}
