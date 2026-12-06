#!/usr/bin/env -S npx tsx
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runGuardCli } from './lib/source-guard.ts';
import { REVIEW_STATUS_PHASE_GUARD } from '../shared/lib/review-status-phase-guard.ts';

const filename = fileURLToPath(import.meta.url);
if (process.argv[1] === filename) {
  runGuardCli(REVIEW_STATUS_PHASE_GUARD, process.argv[2] ?? join(dirname(filename), '..'));
}
