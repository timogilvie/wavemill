#!/usr/bin/env -S npx tsx
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runGuardCli } from './lib/source-guard.ts';
import { ONE_TASK_PACKET_PRODUCER_GUARD } from '../shared/lib/one-task-packet-producer-guard.ts';

const __filename = fileURLToPath(import.meta.url);
const defaultRepoRoot = join(dirname(__filename), '..');

if (process.argv[1] === __filename) {
  runGuardCli(ONE_TASK_PACKET_PRODUCER_GUARD, process.argv[2] ?? defaultRepoRoot);
}
