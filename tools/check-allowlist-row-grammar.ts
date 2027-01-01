#!/usr/bin/env -S npx tsx
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runGuardsCli } from './lib/source-guard.ts';
import { ALLOWLIST_ROW_GRAMMAR_GUARD } from '../shared/lib/allowlist-row-grammar-guard.ts';
const filename = fileURLToPath(import.meta.url);
if (process.argv[1] === filename) runGuardsCli([ALLOWLIST_ROW_GRAMMAR_GUARD], process.argv[2] ?? join(dirname(filename), '..'));
