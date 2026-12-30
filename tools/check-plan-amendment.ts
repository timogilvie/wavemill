#!/usr/bin/env -S npx tsx
/**
 * Preflight guard (HOK-3781): fail when plan amendments are written
 * outside the designated amendment tools (propose-plan-amendment.ts,
 * apply-plan-amendment.ts, and their business logic in plan-amendment.ts).
 *
 * Usage: npx tsx tools/check-plan-amendment.ts [repoRoot]
 */
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runGuardCli } from './lib/source-guard.ts';
import { PLAN_AMENDMENT_GUARD } from '../shared/lib/plan-amendment-guard.ts';

const __filename = fileURLToPath(import.meta.url);
const defaultRepoRoot = join(dirname(__filename), '..');

if (process.argv[1] === __filename) {
  runGuardCli(PLAN_AMENDMENT_GUARD, process.argv[2] ?? defaultRepoRoot);
}
