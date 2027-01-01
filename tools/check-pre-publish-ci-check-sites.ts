#!/usr/bin/env -S npx tsx
/**
 * Preflight guard (HOK-3787): fail on a second invocation of
 * tests/run-ci-required.sh in production code — a second call site would be
 * a second pre-publish-decision site, breaking the one-seam invariant.
 *
 * Usage: npx tsx tools/check-pre-publish-ci-check-sites.ts [repoRoot]
 */
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runGuardCli } from './lib/source-guard.ts';
import { PRE_PUBLISH_CI_CHECK_GUARD } from '../shared/lib/pre-publish-ci-check-guard.ts';

const __filename = fileURLToPath(import.meta.url);
const defaultRepoRoot = join(dirname(__filename), '..');

if (process.argv[1] === __filename) {
  runGuardCli(PRE_PUBLISH_CI_CHECK_GUARD, process.argv[2] ?? defaultRepoRoot);
}
