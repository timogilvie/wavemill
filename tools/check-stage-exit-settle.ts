#!/usr/bin/env -S npx tsx
/**
 * Preflight guard (HOK-3602): fail when a publishStageHead call site is
 * missing its settle step, or when a raw `git status --porcelain` read
 * appears outside the authorised dirty-status readers.
 *
 * Usage: npx tsx tools/check-stage-exit-settle.ts [repoRoot]
 */
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runGuardCli } from './lib/source-guard.ts';
import { STAGE_EXIT_SETTLE_GUARD } from '../shared/lib/stage-exit-settle-guard.ts';

const __filename = fileURLToPath(import.meta.url);
const defaultRepoRoot = join(dirname(__filename), '..');

if (process.argv[1] === __filename) {
  runGuardCli(STAGE_EXIT_SETTLE_GUARD, process.argv[2] ?? defaultRepoRoot);
}
