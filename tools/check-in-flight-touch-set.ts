#!/usr/bin/env -S npx tsx
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runGuardCli } from './lib/source-guard.ts';
import { IN_FLIGHT_TOUCH_SET_GUARD } from '../shared/lib/in-flight-touch-set-guard.ts';

const __filename = fileURLToPath(import.meta.url);
const defaultRepoRoot = join(dirname(__filename), '..');

if (process.argv[1] === __filename) {
  runGuardCli(IN_FLIGHT_TOUCH_SET_GUARD, process.argv[2] ?? defaultRepoRoot);
}
