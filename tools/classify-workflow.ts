#!/usr/bin/env -S npx tsx
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { callLLM } from '../shared/lib/llm-cli.ts';
import { getIssue } from '../shared/lib/linear.ts';
import { createGitRepoProbe, predictTouchSet } from '../shared/lib/touch-set-predictor.ts';
import { appendWorkflowDecision, classifyWorkflow, hasEpicMarker, readWorkflowDecisions, loadWorkflowExamplePool, workflowInputsHash, WORKFLOW_CLASSIFIER_VERSION, type WorkflowDecision, type WorkflowInputs } from '../shared/lib/workflow-classifier.ts';

const issueId = process.argv[2];
if (!issueId) throw new Error('usage: classify-workflow.ts <issue-id> [repo-dir]');
const repoDir = resolve(process.argv[3] ?? process.cwd());
let issue: Awaited<ReturnType<typeof getIssue>>;
try {
  issue = await getIssue(issueId);
} catch (error) {
  const path = process.env.WAVEMILL_WORKFLOW_DECISIONS_FILE ?? resolve(homedir(), '.wavemill/workflow-decisions/decisions.jsonl');
  const inputs: WorkflowInputs = { issueId: issueId.toUpperCase(), title: process.argv[4] ?? issueId, description: process.argv[5] ?? '', project: process.argv[6] ?? '' };
  const decision: WorkflowDecision = {
    schemaVersion: 1, issueId: inputs.issueId, classifierVersion: WORKFLOW_CLASSIFIER_VERSION, inputsHash: workflowInputsHash(inputs), inputs,
    proposal: { workflow: 'standard', confidence: 0, reason: 'Issue context unavailable; safe shadow fallback.' },
    provenance: { kind: 'fallback', diagnostic: error instanceof Error ? error.message : String(error) },
  };
  appendWorkflowDecision(path, decision);
  process.stdout.write(`${JSON.stringify(decision)}\n`);
  process.exit(0);
}
const children = issue.children?.nodes ?? [];
const openChildCount = children.filter((child) => !['completed', 'canceled', 'cancelled'].includes(child.state?.name?.toLowerCase() ?? '')).length;
// isEpic is determined by the label only; the title-regex fallback lives in hasEpicMarker.
let predictedTouchSet: string[] | null = null;
try {
  const touchSet = await predictTouchSet({ id: issue.identifier, title: issue.title, description: issue.description }, { probe: createGitRepoProbe(repoDir) });
  if (touchSet.status !== 'unknown') predictedTouchSet = touchSet.entries.map((entry) => entry.path);
} catch { /* Unknown touch context stays explicitly unknown in the input hash. */ }
const inputs: WorkflowInputs = {
  issueId: issue.identifier,
  title: issue.title,
  description: issue.description ?? '',
  project: issue.project?.name ?? '',
  parent: issue.parent ? `${issue.parent.identifier}: ${issue.parent.title}` : null,
  // isEpic is derived from labels; hasEpicMarker (in workflow-classifier.ts) is
  // the single implementation of the Epic detection rule.
  isEpic: hasEpicMarker({ title: issue.title, labels: issue.labels.nodes }),
  openChildCount,
  predictedTouchSet,
};
const examplesPath = fileURLToPath(new URL('../shared/fixtures/workflow-classifier/gold-examples.json', import.meta.url));
const decisionsPath = process.env.WAVEMILL_WORKFLOW_DECISIONS_FILE ?? resolve(homedir(), '.wavemill/workflow-decisions/decisions.jsonl');
const inputsHash = workflowInputsHash(inputs);
const existing = readWorkflowDecisions(decisionsPath).find((row) => row.issueId.toUpperCase() === inputs.issueId.toUpperCase()
  && row.inputsHash === inputsHash && row.classifierVersion === WORKFLOW_CLASSIFIER_VERSION);
if (existing) {
  process.stdout.write(`${JSON.stringify(existing)}\n`);
  process.exit(0);
}
const examples = loadWorkflowExamplePool(examplesPath, decisionsPath);
const dryRun = process.env.WAVEMILL_DRY_RUN === '1' || process.env.WAVEMILL_DRY_RUN === 'true';
const result = await classifyWorkflow(inputs, examples, async (prompt) => {
  if (dryRun) throw new Error('Dry-run skips model workflow classification.');
  const response = await callLLM(prompt, { taskType: 'classify', repoDir, cwd: repoDir, timeout: 90_000, retry: true, maxRetries: 1 });
  return response.text;
});
const decision: WorkflowDecision = {
  schemaVersion: 1,
  issueId: inputs.issueId,
  classifierVersion: WORKFLOW_CLASSIFIER_VERSION,
  inputsHash,
  inputs,
  proposal: result.proposal,
  provenance: result.provenance,
};
if (!dryRun) appendWorkflowDecision(decisionsPath, decision);
process.stdout.write(`${JSON.stringify(decision)}\n`);
