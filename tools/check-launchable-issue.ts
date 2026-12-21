#!/usr/bin/env -S npx tsx
/**
 * Preflight guard (HOK-3717): fail when any file reimplements the
 * is-it-a-launchable-task predicate outside isLaunchableIssue.
 *
 * Usage: npx tsx tools/check-launchable-issue.ts [repoRoot]
 */
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runGuardsCli } from './lib/source-guard.ts';
import { LAUNCHABLE_ISSUE_GUARD } from '../shared/lib/launchable-issue-guard.ts';

const __filename = fileURLToPath(import.meta.url);
const defaultRepoRoot = join(dirname(__filename), '..');

if (process.argv[1] === __filename) {
  runGuardsCli([LAUNCHABLE_ISSUE_GUARD], process.argv[2] ?? defaultRepoRoot);
}
