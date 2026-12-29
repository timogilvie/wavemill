#!/usr/bin/env -S npx tsx
/**
 * Preflight guard (HOK-3747): fail on a raw `tmux kill-session` call outside
 * the terminal-backend seam. Spec: `shared/lib/kill-session-guard.ts`.
 *
 * Usage: npx tsx tools/check-kill-session.ts [repoRoot]
 */
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runGuardCli } from './lib/source-guard.ts';
import { KILL_SESSION_GUARD } from '../shared/lib/kill-session-guard.ts';

const __filename = fileURLToPath(import.meta.url);
const defaultRepoRoot = join(dirname(__filename), '..');

if (process.argv[1] === __filename) {
  runGuardCli(KILL_SESSION_GUARD, process.argv[2] ?? defaultRepoRoot);
}
