#!/usr/bin/env -S npx tsx
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { acceptCurrentWorkflowDecision, resolveWorkflowDecision, type Workflow } from '../shared/lib/workflow-classifier.ts';

const [action, issueId, workflow, actorArg] = process.argv.slice(2);
if (action !== 'override' && action !== 'accept-current') throw new Error('usage: workflow-decision.ts <override|accept-current> <issue-id> [workflow] [actor]');
if (!issueId || (action === 'override' && !workflow)) throw new Error('issue id and workflow are required');
const path = process.env.WAVEMILL_WORKFLOW_DECISIONS_FILE ?? resolve(homedir(), '.wavemill/workflow-decisions/decisions.jsonl');
const actor = (action === 'override' ? actorArg : workflow) ?? process.env.USER ?? 'operator';
const result = action === 'override'
  ? resolveWorkflowDecision(path, issueId, workflow as Workflow, 'override', actor)
  : acceptCurrentWorkflowDecision(path, issueId, actor);
process.stdout.write(`${JSON.stringify(result)}\n`);
