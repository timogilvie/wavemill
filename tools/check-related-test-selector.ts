#!/usr/bin/env -S npx tsx
/**
 * Preflight guard (HOK-3687): fail when a related-test selection cap or
 * relation-reason filter appears outside tools/related-tests/select-core.ts.
 *
 * Usage: npx tsx tools/check-related-test-selector.ts [repoRoot]
 */
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runGuardsCli } from './lib/source-guard.ts';
import { RELATED_TEST_SELECTOR_GUARD } from '../shared/lib/related-test-selector-guard.ts';

const __filename = fileURLToPath(import.meta.url);
const defaultRepoRoot = join(dirname(__filename), '..');

if (process.argv[1] === __filename) {
  runGuardsCli([RELATED_TEST_SELECTOR_GUARD], process.argv[2] ?? defaultRepoRoot);
}
