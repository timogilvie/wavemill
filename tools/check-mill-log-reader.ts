#!/usr/bin/env -S npx tsx
/**
 * Preflight guard (HOK-3715): fail when a journey file reads the mill log
 * directly instead of using the shared reader primitives from harness.sh.
 *
 * Usage: npx tsx tools/check-mill-log-reader.ts [repoRoot]
 */
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runGuardCli } from './lib/source-guard.ts';
import { MILL_LOG_READER_GUARD } from '../shared/lib/mill-log-reader-guard.ts';

const __filename = fileURLToPath(import.meta.url);
const defaultRepoRoot = join(dirname(__filename), '..');

if (process.argv[1] === __filename) {
  runGuardCli(MILL_LOG_READER_GUARD, process.argv[2] ?? defaultRepoRoot);
}
