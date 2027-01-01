#!/usr/bin/env -S npx tsx
/**
 * HOK-3769 — preflight guard: one Claude credential fact for stage tools.
 *
 * Usage: npx tsx tools/check-claude-credentials.ts [repoRoot]
 */
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runGuardCli } from './lib/source-guard.ts';
import { CLAUDE_CREDENTIALS_GUARD } from '../shared/lib/claude-credentials-guard.ts';

const filename = fileURLToPath(import.meta.url);
if (process.argv[1] === filename) runGuardCli(CLAUDE_CREDENTIALS_GUARD, process.argv[2] ?? join(dirname(filename), '..'));
