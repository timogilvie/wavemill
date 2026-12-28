#!/usr/bin/env -S npx tsx
/**
 * Preflight guard (HOK-3746): fail on a stamp-wording regex, a
 * `classifyArmFault` call without `exitEvidence`, or a private copy of
 * `ArmFailureKind` members. Spec: `shared/lib/stage-exit-cause-guard.ts`.
 *
 * Usage: npx tsx tools/check-stage-exit-cause.ts [repoRoot]
 */
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runGuardCli } from './lib/source-guard.ts';
import { STAGE_EXIT_CAUSE_GUARD } from '../shared/lib/stage-exit-cause-guard.ts';

const __filename = fileURLToPath(import.meta.url);
const defaultRepoRoot = join(dirname(__filename), '..');

if (process.argv[1] === __filename) {
  runGuardCli(STAGE_EXIT_CAUSE_GUARD, process.argv[2] ?? defaultRepoRoot);
}
