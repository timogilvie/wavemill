import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WORKFLOW_DEFINITIONS, appendWorkflowDecision, buildWorkflowPrompt, classifyWorkflow, hasEpicMarker, isLaunchableIssue, loadGoldWorkflowExamples, loadWorkflowExamplePool, parseWorkflowProposal, readWorkflowDecisions, resolveWorkflowDecision, retrieveNearestExamples, workflowInputsHash, type WorkflowDecision, type WorkflowExample, type WorkflowInputs } from './workflow-classifier.ts';
import { buildWorkflowShadowReport } from './workflow-shadow-report.ts';

const task: WorkflowInputs = { issueId: 'HOK-1', title: 'Add login page link', description: 'Add a link to the login page.', project: 'website' };
const examples: WorkflowExample[] = [
  { issueId: 'HOK-2', title: 'Add a page link', description: 'Add a link to the page.', project: 'website', workflow: 'direct' },
  { issueId: 'HOK-3', title: 'Mainnet transaction', description: 'Run a mainnet transaction', project: 'protocol', workflow: 'operate' },
];

test('nearest examples are deterministic and bounded; prompt omits direct launch policy', () => {
  const selected = retrieveNearestExamples(task, examples, 1);
  assert.equal(selected.length, 1);
  assert.equal(selected[0]?.issueId, 'HOK-2');
  const prompt = buildWorkflowPrompt(task, selected);
  assert.match(prompt, /Add a link to the page/);
  assert.doesNotMatch(prompt, /Low-risk enough|never-direct list|predicted touch set at most|CI workflow files/i);
});

test('nearest examples retain deterministic labeled context for a no-overlap task', () => {
  const selected = retrieveNearestExamples({ ...task, title: 'Quantum lattice calibration', description: 'Calibrate a flux lattice.', project: 'research' }, examples, 12);
  assert.deepEqual(selected.map((example) => example.issueId), ['HOK-2', 'HOK-3']);
  assert.doesNotMatch(buildWorkflowPrompt(task, selected), /Labeled examples:\n\n\(none\)/);
});

test('workflow prompt definitions retain two sentences per workflow', () => {
  for (const definition of Object.values(WORKFLOW_DEFINITIONS)) {
    assert.equal((definition.match(/[.!?](?:\s|$)/g) ?? []).length, 2, definition);
  }
});

test('checked-in gold set contains 150 complete, uniquely keyed examples', () => {
  const rows = loadGoldWorkflowExamples(new URL('../fixtures/workflow-classifier/gold-examples.json', import.meta.url).pathname);
  assert.equal(rows.length, 150);
  assert.equal(new Set(rows.map((row) => row.issueId)).size, 150);
  assert.ok(rows.every((row) => row.title && row.project && row.description));
});

test('hard rules classify epic children and live system tasks without calling model', async () => {
  let calls = 0;
  const model = async () => { calls++; return {}; };
  const epic = await classifyWorkflow({ ...task, isEpic: true, openChildCount: 2 }, examples, model);
  assert.equal(epic.proposal.workflow, 'decompose');
  // A non-epic parent with open children routes to decompose (OR, not AND — intentional per HOK-3717 design).
  const parentWithOpenChildren = await classifyWorkflow({ ...task, isEpic: false, openChildCount: 3 }, examples, model);
  assert.equal(parentWithOpenChildren.proposal.workflow, 'decompose');
  assert.equal(parentWithOpenChildren.provenance.kind, 'hard-rule');
  const live = await classifyWorkflow({ ...task, description: 'Execute a mainnet transaction' }, examples, model);
  assert.equal(live.proposal.workflow, 'operate');
  const productionData = await classifyWorkflow({ ...task, description: 'Run migration against production data' }, examples, model);
  assert.equal(productionData.proposal.workflow, 'operate');
  const hyphenatedProductionData = await classifyWorkflow({ ...task, description: 'Run migration against production-data' }, examples, model);
  assert.equal(hyphenatedProductionData.proposal.workflow, 'operate');
  const registry = await classifyWorkflow({ ...task, description: 'Promote version to the model registry' }, examples, model);
  assert.equal(registry.proposal.workflow, 'operate');
  const hyphenatedRegistry = await classifyWorkflow({ ...task, description: 'Promote version to the model-registry' }, examples, model);
  assert.equal(hyphenatedRegistry.proposal.workflow, 'operate');
  assert.equal(calls, 0);
});

test('model output is strict and failed output becomes visible standard fallback', async () => {
  assert.deepEqual(parseWorkflowProposal('{"workflow":"direct","confidence":0.8,"reason":"Known change."}'), { workflow: 'direct', confidence: 0.8, reason: 'Known change.' });
  await assert.rejects(async () => parseWorkflowProposal({ workflow: 'direct', confidence: 1.1, reason: 'bad' }));
  await assert.rejects(async () => parseWorkflowProposal({ workflow: 'direct', confidence: 0.9, reason: 'extra', launchPolicy: 'direct' }));
  const result = await classifyWorkflow(task, examples, async () => 'not json');
  assert.equal(result.proposal.workflow, 'standard');
  assert.equal(result.provenance.kind, 'fallback');
});

test('hash and append are stable and idempotent; resolution stays append-only', () => {
  const dir = mkdtempSync(join(tmpdir(), 'workflow-classifier-'));
  try {
    const path = join(dir, 'decisions.jsonl');
    const decision: WorkflowDecision = { schemaVersion: 1, issueId: task.issueId, classifierVersion: 'v1', inputsHash: workflowInputsHash(task), inputs: task, proposal: { workflow: 'direct', confidence: 0.9, reason: 'Simple.' }, provenance: { kind: 'model' } };
    assert.equal(workflowInputsHash(task), workflowInputsHash({ ...task, predictedTouchSet: [] }));
    appendWorkflowDecision(path, decision); appendWorkflowDecision(path, decision);
    assert.equal(readWorkflowDecisions(path).length, 1);
    const resolved = { ...decision, resolution: { choice: 'standard' as const, source: 'override' as const, actor: 'tim', recordedAt: new Date(0).toISOString(), originalProposal: decision.proposal } };
    appendWorkflowDecision(path, resolved);
    assert.equal(readWorkflowDecisions(path).length, 2);
    assert.deepEqual(JSON.parse(readFileSync(path, 'utf8').split('\n')[1]!), resolved);
    const pool = loadWorkflowExamplePool(new URL('../fixtures/workflow-classifier/gold-examples.json', import.meta.url).pathname, path);
    assert.equal(pool.length, 151);
    assert.equal(pool.find((row) => row.issueId === 'HOK-1')?.workflow, 'standard');
    const reclassified = { ...decision, classifierVersion: 'v2', inputsHash: 'a'.repeat(64), proposal: { workflow: 'interactive' as const, confidence: 0.7, reason: 'new proposal' } };
    appendWorkflowDecision(path, reclassified);
    const rows = readWorkflowDecisions(path);
    assert.equal(rows.at(-1)?.proposal.workflow, 'interactive');
    assert.equal(rows.at(-1)?.resolution?.choice, 'standard');
    assert.equal(rows.at(-1)?.resolution?.originalProposal.workflow, 'direct');
    resolveWorkflowDecision(path, 'HOK-1', 'operate', 'override', 'tim', new Date(1));
    const changed = readWorkflowDecisions(path);
    assert.equal(changed.at(-1)?.resolution?.choice, 'operate');
    assert.equal(changed.at(-1)?.resolution?.originalProposal.workflow, 'interactive');
    const reclassifiedAgain = { ...decision, classifierVersion: 'v3', inputsHash: 'b'.repeat(64), proposal: { workflow: 'direct' as const, confidence: 0.8, reason: 'latest proposal' } };
    appendWorkflowDecision(path, reclassifiedAgain);
    assert.equal(readWorkflowDecisions(path).at(-1)?.resolution?.choice, 'operate');
    resolveWorkflowDecision(path, 'HOK-1', 'operate', 'override', 'tim', new Date(2));
    assert.equal(readWorkflowDecisions(path).length, changed.length + 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('shadow report excludes unresolved rows and counts safety failures', () => {
  const record = (issueId: string, workflow: WorkflowDecision['proposal']['workflow'], choice?: WorkflowDecision['resolution']): WorkflowDecision => ({ schemaVersion: 1, issueId, classifierVersion: 'v1', inputsHash: 'hash', inputs: task, proposal: { workflow, confidence: 1, reason: 'test' }, provenance: { kind: 'model' }, ...(choice ? { resolution: choice } : {}) });
  const direct = record('HOK-1', 'direct');
  const report = buildWorkflowShadowReport([{ ...direct, resolution: { choice: 'operate', source: 'override', actor: 'tim', recordedAt: '', originalProposal: direct.proposal } }, record('HOK-2', 'standard')]);
  assert.equal(report.resolved, 1); assert.equal(report.overrideRate, 1); assert.equal(report.safetyCounter, 1);
  assert.equal(report.byProposedWorkflow.direct.resolved, 1);
  assert.equal(report.byProposedWorkflow.direct.overrides, 1);
  assert.equal(report.confusion.direct.operate, 1);
  assert.equal(report.unresolved, 1);
  const empty = buildWorkflowShadowReport([]);
  assert.equal(empty.overrideRate, null);
  assert.equal(empty.byProposedWorkflow.standard.overrideRate, null);
});

test('hasEpicMarker detects epic label (case-insensitive)', () => {
  assert.ok(hasEpicMarker({ title: 'Normal', labels: [{ name: 'Epic' }] }));
  assert.ok(hasEpicMarker({ title: 'Normal', labels: [{ name: 'EPIC' }] }));
});

test('hasEpicMarker detects workflow:decompose label', () => {
  assert.ok(hasEpicMarker({ title: 'Normal', labels: [{ name: 'workflow:decompose' }] }));
});

test('hasEpicMarker detects [Epic] title prefix', () => {
  assert.ok(hasEpicMarker({ title: '[Epic] Big feature', labels: [] }));
  assert.ok(hasEpicMarker({ title: 'Epic: some initiative', labels: [] }));
});

test('hasEpicMarker returns false for plain tasks', () => {
  assert.ok(!hasEpicMarker({ title: 'Fix a bug', labels: [{ name: 'bug' }] }));
});

test('isLaunchableIssue returns true with no children', () => {
  assert.ok(isLaunchableIssue({ title: 'Leaf task', labels: [], children: { nodes: [] } }));
});

test('isLaunchableIssue returns false when epic marker present', () => {
  assert.ok(!isLaunchableIssue({ title: 'Normal', labels: [{ name: 'Epic' }], children: { nodes: [] } }));
});

test('isLaunchableIssue returns false when any child is non-terminal', () => {
  assert.ok(!isLaunchableIssue({ title: 'Normal', labels: [], children: { nodes: [{ state: { type: 'started' } }] } }));
});

test('isLaunchableIssue returns true when all children are terminal', () => {
  const issue = { title: 'Normal', labels: [], children: { nodes: [{ state: { type: 'completed' } }, { state: { type: 'canceled' } }] } };
  assert.ok(isLaunchableIssue(issue));
});

test('isLaunchableIssue returns true when child has completedAt fallback', () => {
  assert.ok(isLaunchableIssue({ title: 'Normal', labels: [], children: { nodes: [{ completedAt: '2026-01-01T00:00:00Z' }] } }));
});

test('isLaunchableIssue returns false when child state is unknown', () => {
  assert.ok(!isLaunchableIssue({ title: 'Normal', labels: [], children: { nodes: [{}] } }));
});
