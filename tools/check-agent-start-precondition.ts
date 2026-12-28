#!/usr/bin/env -S npx tsx
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runGuardCli } from './lib/source-guard.ts';
import { AGENT_START_PRECONDITION_GUARD } from '../shared/lib/agent-start-precondition-guard.ts';
const filename = fileURLToPath(import.meta.url);
if (process.argv[1] === filename) runGuardCli(AGENT_START_PRECONDITION_GUARD, process.argv[2] ?? join(dirname(filename), '..'));
