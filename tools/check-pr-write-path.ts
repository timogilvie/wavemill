#!/usr/bin/env -S npx tsx
/**
 * Preflight guard (HOK-3771): fail when PR title/body writes use
 * the deprecated `gh pr edit` command instead of the REST API.
 *
 * Usage: npx tsx tools/check-pr-write-path.ts [repoRoot]
 */
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runGuardCli } from './lib/source-guard.ts';
import { PR_WRITE_PATH_GUARD } from '../shared/lib/pr-write-path-guard.ts';

const __filename = fileURLToPath(import.meta.url);
const defaultRepoRoot = join(dirname(__filename), '..');

if (process.argv[1] === __filename) {
  runGuardCli(PR_WRITE_PATH_GUARD, process.argv[2] ?? defaultRepoRoot);
}
