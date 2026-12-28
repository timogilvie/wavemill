#!/usr/bin/env -S npx tsx
/**
 * Preflight guard (HOK-3782, enforced by HOK-3236): fail on a new private
 * implementation that re-parses declared file lists outside
 * `extractPredictedFiles` in `task-packet-utils.ts`.
 *
 * Usage: npx tsx tools/check-file-list-parser.ts [repoRoot]
 */
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runGuardCli } from './lib/source-guard.ts';
import { FILE_LIST_PARSER_GUARD } from '../shared/lib/file-list-parser-guard.ts';

const __filename = fileURLToPath(import.meta.url);
const defaultRepoRoot = join(dirname(__filename), '..');

if (process.argv[1] === __filename) {
  runGuardCli(FILE_LIST_PARSER_GUARD, process.argv[2] ?? defaultRepoRoot);
}
