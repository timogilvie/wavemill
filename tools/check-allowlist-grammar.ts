#!/usr/bin/env -S npx tsx
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ALLOWLIST_GRAMMAR_GUARD } from '../shared/lib/allowlist-grammar-guard.ts';
import { runGuardCli } from './lib/source-guard.ts';

const __filename = fileURLToPath(import.meta.url);
const defaultRepoRoot = join(dirname(__filename), '..');
if (process.argv[1] === __filename) runGuardCli(ALLOWLIST_GRAMMAR_GUARD, process.argv[2] ?? defaultRepoRoot);
