#!/usr/bin/env -S npx tsx
/** Preflight guard (HOK-3694): preserve one scope-finding category. */
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runGuardCli } from './lib/source-guard.ts';
import { SCOPE_FINDING_CATEGORY_GUARD } from '../shared/lib/scope-finding-category-guard.ts';
import { REVIEW_SCOPE_VIOLATION_CATEGORY } from '../shared/lib/review-scope-guard.ts';

const __filename = fileURLToPath(import.meta.url);
const defaultRepoRoot = join(dirname(__filename), '..');

if (process.argv[1] === __filename) {
  if (process.argv[2] === '--category') {
    process.stdout.write(`${REVIEW_SCOPE_VIOLATION_CATEGORY}\n`);
  } else {
    runGuardCli(SCOPE_FINDING_CATEGORY_GUARD, process.argv[2] ?? defaultRepoRoot);
  }
}
