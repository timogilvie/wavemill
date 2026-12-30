#!/usr/bin/env -S npx tsx
/**
 * check-behind-base — preflight guard to enforce centralized behind-base decision (HOK-3796).
 *
 * Prevents new private implementations of behind-base detection by checking for
 * merge-base --is-ancestor, rev-list counting, mergeStateStatus === 'BEHIND',
 * and mergeable conditionals outside approved locations.
 */
import { runBehindBaseGuard } from '../shared/lib/behind-base-guard.ts';

const success = await runBehindBaseGuard({ repoDir: process.cwd() });
process.exit(success ? 0 : 1);
