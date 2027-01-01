#!/usr/bin/env -S npx tsx
/**
 * Preflight guard (HOK-3749): fail when any file compares the running mill's
 * install against its base outside I11-mill-code-behind-base.
 *
 * Usage: npx tsx tools/check-mill-code-currency.ts [repoRoot]
 */
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runGuardsCli } from './lib/source-guard.ts';
import { MILL_CODE_CURRENCY_GUARD } from '../shared/lib/mill-code-currency-guard.ts';

const __filename = fileURLToPath(import.meta.url);
const defaultRepoRoot = join(dirname(__filename), '..');

if (process.argv[1] === __filename) {
  runGuardsCli([MILL_CODE_CURRENCY_GUARD], process.argv[2] ?? defaultRepoRoot);
}
