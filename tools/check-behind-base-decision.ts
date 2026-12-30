#!/usr/bin/env -S npx tsx
/**
 * Preflight guard (HOK-3796): fail when duplicate behind-base decision logic,
 * threshold-based detection, or commit-count comparisons exist elsewhere.
 *
 * The one implementation is in promotion-controller.ts: `isAncestor` folded
 * into `updateBranchWithBase`.
 *
 * Usage: npx tsx tools/check-behind-base-decision.ts [repoRoot]
 */
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runGuardCli } from './lib/source-guard.ts';
import { behindBaseDecisionGuard } from '../shared/lib/behind-base-decision-guard.ts';

const __filename = fileURLToPath(import.meta.url);
const defaultRepoRoot = join(dirname(__filename), '..');

if (process.argv[1] === __filename) {
  runGuardCli(behindBaseDecisionGuard, process.argv[2] ?? defaultRepoRoot);
}
