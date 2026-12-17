#!/usr/bin/env -S npx tsx
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runGuardCli } from './lib/source-guard.ts';
import { TERMINAL_RELEASE_DECISION_GUARD } from '../shared/lib/terminal-release-decision-guard.ts';

const filename = fileURLToPath(import.meta.url);
if (process.argv[1] === filename) {
  runGuardCli(TERMINAL_RELEASE_DECISION_GUARD, process.argv[2] ?? join(dirname(filename), '..'));
}
