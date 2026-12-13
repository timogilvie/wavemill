#!/usr/bin/env -S npx tsx
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runGuardCli } from './lib/source-guard.ts';
import { REVIEW_VERDICT_SOURCE_GUARD } from '../shared/lib/review-verdict-source-guard.ts';

const __filename = fileURLToPath(import.meta.url);
const defaultRepoRoot = join(dirname(__filename), '..');
if (process.argv[1] === __filename) {
  runGuardCli(REVIEW_VERDICT_SOURCE_GUARD, process.argv[2] ?? defaultRepoRoot);
}
