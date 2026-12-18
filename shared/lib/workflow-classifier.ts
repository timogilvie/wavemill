import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { compileSchemaValidator, loadPrecompiledValidator, WORKFLOW_DECISION_AJV_OPTIONS, type SchemaValidatorFunction } from './schema-validators.ts';
import { acquireStateLockSync, releaseStateLock } from './state-lock.ts';

export const WORKFLOW_CLASSIFIER_VERSION = 'workflow-classifier-v0.1';

export interface LaunchableIssueCandidate {
  title: string;
  labels: ReadonlyArray<{ name: string }>;
  children?: {
    nodes: ReadonlyArray<{
      state?: { type?: string | null } | null;
      completedAt?: string | null;
      canceledAt?: string | null;
    }>;
  } | null;
}

/** Returns true when the issue's title or labels mark it as an epic/container. */
export function hasEpicMarker(issue: Pick<LaunchableIssueCandidate, 'title' | 'labels'>): boolean {
  const labelNames = issue.labels.map((l) => l.name.trim().toLowerCase());
  if (labelNames.includes('epic') || labelNames.includes('workflow:decompose')) return true;
  return /^\s*\[?epic\]?\b/i.test(issue.title);
}

/**
 * Returns false (= container, not a launchable task) when any of:
 * - a label normalises to `workflow:decompose`
 * - a label normalises to `epic` or the title matches the [Epic] marker
 * - at least one child has an open state (not completed/canceled)
 *
 * Relation targets never carry children; missing children are treated as
 * "no open child" so label/marker rules still apply.
 */
export function isLaunchableIssue(issue: LaunchableIssueCandidate): boolean {
  if (hasEpicMarker(issue)) return false;
  const children = issue.children?.nodes ?? [];
  for (const child of children) {
    const type = child.state?.type?.toLowerCase() ?? '';
    const terminal = type === 'completed' || type === 'canceled' || child.completedAt != null || child.canceledAt != null;
    if (!terminal) return false;
  }
  return true;
}
export const WORKFLOWS = ['direct', 'standard', 'investigate', 'interactive', 'operate', 'decompose'] as const;
export type Workflow = (typeof WORKFLOWS)[number];

export interface WorkflowInputs {
  issueId: string;
  title: string;
  description: string;
  project: string;
  parent?: string | null;
  isEpic?: boolean;
  openChildCount?: number | null;
  predictedTouchSet?: string[] | null;
}

export interface WorkflowExample extends Pick<WorkflowInputs, 'issueId' | 'title' | 'description' | 'project'> {
  workflow: Workflow;
}

export interface WorkflowProposal {
  workflow: Workflow;
  confidence: number;
  reason: string;
}

export interface WorkflowDecision {
  schemaVersion: 1;
  issueId: string;
  classifierVersion: string;
  inputsHash: string;
  inputs: WorkflowInputs;
  proposal: WorkflowProposal;
  provenance: { kind: 'model' | 'hard-rule' | 'fallback'; rule?: string; diagnostic?: string };
  resolution?: { choice: Workflow; source: 'override' | 'accepted'; actor: string; recordedAt: string; originalProposal: WorkflowProposal };
}

const workflowDecisionSchemaPath = new URL('../schemas/workflow-decision.schema.json', import.meta.url).pathname;
let workflowDecisionValidator: SchemaValidatorFunction | undefined;
function validateWorkflowDecision(value: unknown): boolean {
  if (!workflowDecisionValidator) {
    const schemaText = readFileSync(workflowDecisionSchemaPath, 'utf8');
    workflowDecisionValidator = loadPrecompiledValidator('workflow-decision', schemaText, WORKFLOW_DECISION_AJV_OPTIONS, 'ajv/dist/2020')
      ?? compileSchemaValidator(JSON.parse(schemaText), WORKFLOW_DECISION_AJV_OPTIONS, 'ajv/dist/2020');
  }
  return workflowDecisionValidator(value);
}

export const WORKFLOW_DEFINITIONS: Record<Workflow, string> = {
  direct: 'A change with a known pattern and a small blast radius. One model can do it from the issue text without a plan, and a wrong result is cheap to catch in review and to revert.',
  standard: 'Technical work that needs a plan before code: several files or components, a design choice, or a risky surface. It runs plan, code, review, and it is the default when nothing else fits.',
  investigate: 'The output is knowledge: a report, a measurement, an audit, a spike result or a design memo. The PR adds documents, data or throwaway code and changes no production behavior.',
  interactive: 'The issue needs a person to decide or judge. A decision is open, the goal is unclear, or the result depends on taste and takes several rounds; the session can end in a PR, such as a redesigned page, or in issues rewritten so they can run.',
  operate: 'The deliverable is an action, not a change to code: a step run against a live system (mainnet, a testnet, production infrastructure, production data, a model registry), or a step a person does by hand (an account, a sign-up, a key, a meeting). A PR may be part of it, but the risk is in the execution, so it needs a runbook, a rehearsal where one is possible, and a human gate.',
  decompose: 'The issue is a container: an epic, programme or umbrella whose work lives in child issues. The output is a set of child issues, each with a workflow label and its dependencies.',
};

const normalize = (s: string) => s.toLocaleLowerCase().normalize('NFKD').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const tokens = (s: string) => new Set(normalize(s).split(/\s+/).filter((t) => t.length > 2));

export function workflowInputsHash(inputs: WorkflowInputs): string {
  const normalized = {
    issueId: inputs.issueId.trim().toUpperCase(), title: inputs.title.trim(), description: inputs.description.trim(),
    project: inputs.project.trim(), parent: inputs.parent?.trim() ?? null, isEpic: inputs.isEpic ?? false,
    openChildCount: inputs.openChildCount ?? null, predictedTouchSet: [...(inputs.predictedTouchSet ?? [])].sort(),
  };
  return createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
}

export function retrieveNearestExamples(inputs: WorkflowInputs, examples: WorkflowExample[], limit = 12): WorkflowExample[] {
  const query = tokens(`${inputs.title} ${inputs.project} ${inputs.description}`);
  const scored = examples.map((example) => {
    const words = tokens(`${example.title} ${example.project} ${example.description}`);
    let overlap = 0;
    for (const word of query) if (words.has(word)) overlap++;
    const score = overlap / Math.max(1, Math.sqrt(query.size * words.size));
    return { example, score };
  }).sort((a, b) => b.score - a.score || a.example.issueId.localeCompare(b.example.issueId));
  const picked: WorkflowExample[] = [];
  const counts = new Map<Workflow, number>();
  for (const { example } of scored) {
    const count = counts.get(example.workflow) ?? 0;
    if (count < Math.ceil(limit / WORKFLOWS.length)) {
      picked.push(example); counts.set(example.workflow, count + 1);
      if (picked.length >= limit) break;
    }
  }
  return picked;
}

export function buildWorkflowPrompt(inputs: WorkflowInputs, examples: WorkflowExample[]): string {
  const definitions = WORKFLOWS.map((workflow) => `${workflow}: ${WORKFLOW_DEFINITIONS[workflow]}`).join('\n');
  const examplesText = examples.map((e) => JSON.stringify({ title: e.title, project: e.project, description: e.description, workflow: e.workflow })).join('\n');
  return [
    'Choose the workflow that best matches the human intent shown by the examples. Treat examples as labels, not rules.',
    'Do not apply launch-risk or direct-eligibility policy. Return only JSON: {"workflow": one allowed label, "confidence": number from 0 to 1, "reason": one concise line}.',
    'Workflow definitions:', definitions, 'Labeled examples:', examplesText || '(none)',
    'Task:', JSON.stringify({ title: inputs.title, project: inputs.project, description: inputs.description, parent: inputs.parent ?? null, openChildCount: inputs.openChildCount ?? null, predictedTouchSet: inputs.predictedTouchSet ?? null }),
  ].join('\n\n');
}

export function parseWorkflowProposal(value: unknown): WorkflowProposal {
  const obj = typeof value === 'string' ? JSON.parse(value) as unknown : value;
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error('classifier output must be a JSON object');
  const row = obj as Record<string, unknown>;
  if (Object.keys(row).some((key) => !['workflow', 'confidence', 'reason'].includes(key))
    || ['workflow', 'confidence', 'reason'].some((key) => !(key in row))) throw new Error('classifier output must contain only workflow, confidence and reason');
  if (!WORKFLOWS.includes(row.workflow as Workflow)) throw new Error('classifier returned an unknown workflow');
  if (typeof row.confidence !== 'number' || !Number.isFinite(row.confidence) || row.confidence < 0 || row.confidence > 1) throw new Error('classifier confidence must be between 0 and 1');
  if (typeof row.reason !== 'string' || !row.reason.trim() || /[\r\n]/.test(row.reason)) throw new Error('classifier reason must be one non-empty line');
  return { workflow: row.workflow as Workflow, confidence: row.confidence, reason: row.reason.trim().slice(0, 240) };
}

export function isWorkflowDecision(value: unknown): value is WorkflowDecision {
  if (!validateWorkflowDecision(value)) return false;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const row = value as Partial<WorkflowDecision>;
  const inputs = row.inputs as WorkflowInputs | undefined;
  if (row.schemaVersion !== 1 || typeof row.issueId !== 'string' || !row.issueId.trim()
    || typeof row.classifierVersion !== 'string' || !row.classifierVersion
    || typeof row.inputsHash !== 'string' || !/^[a-f0-9]{64}$/i.test(row.inputsHash)
    || !inputs || typeof inputs !== 'object' || inputs.issueId !== row.issueId
    || typeof inputs.title !== 'string' || typeof inputs.description !== 'string' || typeof inputs.project !== 'string'
    || (inputs.openChildCount !== undefined && inputs.openChildCount !== null && (!Number.isInteger(inputs.openChildCount) || inputs.openChildCount < 0))
    || (inputs.predictedTouchSet !== undefined && inputs.predictedTouchSet !== null && (!Array.isArray(inputs.predictedTouchSet) || !inputs.predictedTouchSet.every((file) => typeof file === 'string')))
    || !row.provenance || !['model', 'hard-rule', 'fallback'].includes(row.provenance.kind)) return false;
  try { parseWorkflowProposal(row.proposal); } catch { return false; }
  if (row.resolution) {
    if (!WORKFLOWS.includes(row.resolution.choice) || !['override', 'accepted'].includes(row.resolution.source)
      || !row.resolution.actor || !row.resolution.recordedAt) return false;
    try { parseWorkflowProposal(row.resolution.originalProposal); } catch { return false; }
  }
  return true;
}

export function classifyWorkflow(inputs: WorkflowInputs, examples: WorkflowExample[], callModel: (prompt: string) => Promise<unknown>): Promise<{ proposal: WorkflowProposal; provenance: WorkflowDecision['provenance'] }> {
  const epicMarker = inputs.isEpic || (inputs.title ? hasEpicMarker({ title: inputs.title, labels: [] }) : false);
  if (epicMarker || (inputs.openChildCount ?? 0) > 0) return Promise.resolve({ proposal: { workflow: 'decompose', confidence: 1, reason: 'Issue is a container or has open child issues.' }, provenance: { kind: 'hard-rule', rule: 'container-or-open-children' } });
  const text = `${inputs.title}\n${inputs.description}\n${inputs.project}\n${inputs.parent ?? ''}`;
  if (/\b(mainnet|testnet|production[\s-]+(?:data|infrastructure)|model[\s-]+registry)\b/i.test(text)) return Promise.resolve({ proposal: { workflow: 'operate', confidence: 1, reason: 'Task explicitly runs against a live system or production resource.' }, provenance: { kind: 'hard-rule', rule: 'live-system-operation' } });
  return callModel(buildWorkflowPrompt(inputs, retrieveNearestExamples(inputs, examples)))
    .then((raw) => ({ proposal: parseWorkflowProposal(raw), provenance: { kind: 'model' as const } }))
    .catch((error: unknown) => ({ proposal: { workflow: 'standard' as const, confidence: 0, reason: 'Classifier unavailable; safe shadow fallback.' }, provenance: { kind: 'fallback' as const, diagnostic: error instanceof Error ? error.message : String(error) } }));
}

export function readWorkflowDecisions(path: string): WorkflowDecision[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8').split('\n').filter(Boolean).flatMap((line) => {
    try { const value: unknown = JSON.parse(line); return isWorkflowDecision(value) ? [value] : []; } catch { return []; }
  });
}

export function loadGoldWorkflowExamples(path: string): WorkflowExample[] {
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown;
  const examples = Array.isArray(parsed) ? parsed : (parsed as { examples?: unknown })?.examples;
  if (!Array.isArray(examples)) throw new Error('gold workflow example snapshot must contain an examples array');
  return examples.filter((row): row is WorkflowExample => Boolean(row && typeof row === 'object'
    && typeof (row as WorkflowExample).issueId === 'string'
    && typeof (row as WorkflowExample).title === 'string'
    && typeof (row as WorkflowExample).project === 'string'
    && typeof (row as WorkflowExample).description === 'string'
    && WORKFLOWS.includes((row as WorkflowExample).workflow)));
}

export function appendWorkflowDecision(path: string, decision: WorkflowDecision): void {
  if (!isWorkflowDecision(decision)) throw new Error('invalid workflow decision record');
  mkdirSync(dirname(path), { recursive: true });
  const lock = acquireStateLockSync(path, { timeoutMs: 5_000, purpose: 'workflow-decision-append' });
  try {
    const existing = readWorkflowDecisions(path);
    const sameKey = existing.filter((row) => row.issueId === decision.issueId && row.inputsHash === decision.inputsHash && row.classifierVersion === decision.classifierVersion);
    if (decision.resolution) {
      const previousResolution = sameKey.at(-1)?.resolution;
      if (previousResolution?.choice === decision.resolution.choice && previousResolution.source === decision.resolution.source) return;
    } else {
      if (sameKey.length > 0) return;
      const priorHumanLabel = [...existing].reverse().find((row) => row.issueId.toUpperCase() === decision.issueId.toUpperCase() && row.resolution)?.resolution;
      if (priorHumanLabel) decision = { ...decision, resolution: priorHumanLabel };
    }
    appendFileSync(path, `${JSON.stringify(decision)}\n`, { encoding: 'utf8', mode: 0o600 });
  } finally { releaseStateLock(lock); }
}

export function latestWorkflowDecisions(records: WorkflowDecision[]): WorkflowDecision[] {
  const latest = new Map<string, WorkflowDecision>();
  for (const row of records) latest.set(`${row.issueId.toUpperCase()}\0${row.inputsHash}\0${row.classifierVersion}`, row);
  return [...latest.values()];
}

export function loadWorkflowExamplePool(goldSnapshotPath: string, decisionsPath: string): WorkflowExample[] {
  const gold = loadGoldWorkflowExamples(goldSnapshotPath);
  const byKey = new Map(gold.map((row) => [`gold:${row.issueId.toUpperCase()}`, row]));
  for (const decision of latestWorkflowDecisions(readWorkflowDecisions(decisionsPath))) {
    if (!decision.resolution) continue;
    const { issueId, title, description, project } = decision.inputs;
    if (!issueId || !title.trim() || !description.trim() || !project.trim() || !WORKFLOWS.includes(decision.resolution.choice)) continue;
    byKey.set(`decision:${issueId.toUpperCase()}:${decision.inputsHash}:${decision.classifierVersion}`, { issueId, title, description, project, workflow: decision.resolution.choice });
  }
  return [...byKey.values()].sort((a, b) => a.issueId.localeCompare(b.issueId));
}

export function resolveWorkflowDecision(path: string, issueId: string, choice: Workflow, source: 'override' | 'accepted', actor: string, now = new Date()): WorkflowDecision {
  if (!WORKFLOWS.includes(choice)) throw new Error(`invalid workflow: ${choice}`);
  const rows = readWorkflowDecisions(path).filter((row) => row.issueId.toUpperCase() === issueId.toUpperCase());
  const latest = rows.at(-1);
  if (!latest) throw new Error(`no workflow proposal recorded for ${issueId}`);
  if (latest.resolution?.choice === choice && latest.resolution.source === source) return latest;
  const resolved = { ...latest, resolution: { choice, source, actor, recordedAt: now.toISOString(), originalProposal: latest.proposal } };
  appendWorkflowDecision(path, resolved);
  return resolved;
}

export function acceptCurrentWorkflowDecision(path: string, issueId: string, actor: string, now = new Date()): WorkflowDecision {
  const latest = readWorkflowDecisions(path).filter((row) => row.issueId.toUpperCase() === issueId.toUpperCase()).at(-1);
  if (!latest) throw new Error(`no workflow proposal recorded for ${issueId}`);
  if (latest.resolution) return latest;
  return resolveWorkflowDecision(path, issueId, latest.proposal.workflow, 'accepted', actor, now);
}
