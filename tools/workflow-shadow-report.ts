#!/usr/bin/env -S npx tsx
import { resolve } from 'node:path';
import { homedir } from 'node:os';
import { readWorkflowDecisions } from '../shared/lib/workflow-classifier.ts';
import { buildWorkflowShadowReport } from '../shared/lib/workflow-shadow-report.ts';

const path = process.argv[2] ?? resolve(homedir(), '.wavemill/workflow-decisions/decisions.jsonl');
process.stdout.write(`${JSON.stringify(buildWorkflowShadowReport(readWorkflowDecisions(path)), null, 2)}\n`);
