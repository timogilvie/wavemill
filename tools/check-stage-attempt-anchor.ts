#!/usr/bin/env -S npx tsx
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runGuardCli } from './lib/source-guard.ts';
import { STAGE_ATTEMPT_ANCHOR_GUARD } from '../shared/lib/stage-attempt-anchor-guard.ts';

const filename = fileURLToPath(import.meta.url);
if (process.argv[1] === filename) runGuardCli(STAGE_ATTEMPT_ANCHOR_GUARD, process.argv[2] ?? join(dirname(filename), '..'));
