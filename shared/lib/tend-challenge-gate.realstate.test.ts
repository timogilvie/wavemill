/**
 * Tend challenge-gate stall predicate exercised against real-state fixtures
 * (HOK-3225). The invariant under test is HOK-3128: a tracked no-PR sibling is
 * live only while the shared task-progress primitive shows evidence; this test
 * drives the predicate with real `.updatedAt` values from the challenge-pair
 * and aborted fixtures.
 */
import { strict as assert } from 'node:assert';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { buildWorkflowState } from '../../tests/lib/task-builder.ts';
import { resolveUnresolvablePair } from './challenge-pair-resolver.ts';
import {
  applyChallengePairGates,
  classifyPairUnresolvableState,
  isNoPrSiblingStalled,
  loadWorkflowStateChallengeData,
  type TaskEvalState,
} from './tend-challenge-gate.ts';
import type { WorkflowState, TaskRecord } from './workflow-state.ts';

const FIXTURE_DIR = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  'tests',
  'fixtures',
  'real-state',
);

interface Fixture {
  workflowState: WorkflowState;
}

function loadFixture(file: string): Fixture {
  return JSON.parse(readFileSync(join(FIXTURE_DIR, file), 'utf-8')) as Fixture;
}

function pickChallengerRow(state: WorkflowState): { taskId: string; task: TaskRecord } {
  const entries = Object.entries(state.tasks ?? {});
  const challenger = entries.find(([id]) => id.endsWith('_c'));
  assert.ok(challenger, 'fixture must carry a challenger row');
  return { taskId: challenger[0], task: challenger[1] };
}

function siblingFromTask(taskId: string, task: TaskRecord): TaskEvalState {
  const updatedAt = typeof task.updated === 'string' ? Date.parse(task.updated) : null;
  return {
    issueId: taskId,
    prNumber: null,
    role: 'challenger',
    branch: typeof task.branch === 'string' ? task.branch : null,
    challengeStage: typeof task.challengeStage === 'string' ? task.challengeStage : null,
    model: null,
    updatedAt: Number.isFinite(updatedAt) ? (updatedAt as number) : null,
    evalFailed: task.evalFailed === true,
    evalCompleted: task.evalCompleted === true,
    evalHardFailureRetryCount:
      typeof task.evalHardFailureRetryCount === 'number' ? task.evalHardFailureRetryCount : 0,
    comparisonState: typeof task.comparisonState === 'string' ? task.comparisonState : null,
    challengeAborted: typeof task.challengeAborted === 'string' ? task.challengeAborted : null,
    challengeAbortedDetail: null,
    challengeAbortedNextAction: null,
    challengeAbortedStage: null,
  };
}

test('isNoPrSiblingStalled: a live hook within the grace is not stalled', () => {
  const { taskId, task } = pickChallengerRow(loadFixture('2026-10-22-challenge-pair.json').workflowState);
  const sibling = siblingFromTask(taskId, task);
  const nowMs = (sibling.updatedAt ?? 0) + 60_000;
  // Progress with a fresh `working` state must never be classed stalled.
  const stalled = isNoPrSiblingStalled({
    sibling,
    progress: {
      lastProgressAt: new Date(nowMs - 1_000).toISOString(),
      sources: [],
      agentState: 'working',
      agentIdle: false,
      terminal: false,
      terminalIdle: false,
      stalled: false,
      blockingPrompt: false,
    },
    nowMs,
  });
  assert.equal(stalled, false, 'live hook within grace must not stall the gate');
});

test('isNoPrSiblingStalled: terminal progress past orphan grace is stalled', () => {
  const { taskId, task } = pickChallengerRow(loadFixture('2026-10-22-aborted.json').workflowState);
  const sibling = siblingFromTask(taskId, task);
  // Force "aborted" into the sibling so terminal is unambiguous.
  const nowMs = (sibling.updatedAt ?? 0) + 24 * 3600_000;
  const stalled = isNoPrSiblingStalled({
    sibling,
    progress: {
      lastProgressAt: new Date((sibling.updatedAt ?? 0)).toISOString(),
      sources: [],
      agentState: 'idle',
      agentIdle: true,
      terminal: true,
      terminalIdle: true,
      stalled: true,
      blockingPrompt: false,
    },
    nowMs,
  });
  assert.equal(stalled, true, 'terminal + past orphan grace must stall');
});

test('isNoPrSiblingStalled: undefined progress keeps legacy "live" behaviour', () => {
  const { taskId, task } = pickChallengerRow(loadFixture('2026-10-22-challenge-pair.json').workflowState);
  const sibling = siblingFromTask(taskId, task);
  const stalled = isNoPrSiblingStalled({
    sibling,
    progress: undefined,
    nowMs: Date.now(),
  });
  assert.equal(stalled, false, 'undefined progress must not stall (preserves legacy semantics)');
});

// ── HOK-3563: a retired arm whose state row lost its abort stamp ────────────

interface AbortIncident {
  rows: Record<string, TaskRecord>;
  artifact: Record<string, unknown>;
  expected: { reason: string; winner: string; terminalReason: string };
}

const ABORT_INCIDENT = JSON.parse(readFileSync(
  join(FIXTURE_DIR, '..', 'incident-replay', 'real', 'hok3563-abort-projection', 'incident.json'),
  'utf-8',
)) as AbortIncident;
const PAIR = 'HOK-3544';

function abortWorld(t: TestContext, options: {
  artifact?: string;
  at?: 'live' | 'archive';
  rows?: Record<string, TaskRecord>;
} = {}): string {
  const repoDir = mkdtempSync(join(tmpdir(), 'hok3563-'));
  t.after(() => rmSync(repoDir, { recursive: true, force: true }));
  mkdirSync(join(repoDir, '.wavemill', 'evals'), { recursive: true });
  writeFileSync(join(repoDir, '.wavemill-config.json'), '{}');
  writeFileSync(
    join(repoDir, '.wavemill', 'workflow-state.json'),
    JSON.stringify(buildWorkflowState(options.rows ?? ABORT_INCIDENT.rows)),
  );
  const slug = ABORT_INCIDENT.rows[`${PAIR}_c`]!.slug!;
  const dir = options.at === 'archive'
    ? join(repoDir, '.wavemill', 'evals', 'artifacts', `${PAIR}_c`)
    : join(repoDir, 'worktrees', slug, 'features', slug);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, '.challenge-aborted.json'), options.artifact ?? JSON.stringify(ABORT_INCIDENT.artifact));
  return repoDir;
}

const verdict = (repoDir: string) =>
  classifyPairUnresolvableState(loadWorkflowStateChallengeData(repoDir).taskStateByPair.get(PAIR), 2);

for (const at of ['live', 'archive'] as const) {
  // protects: a green primary waiting on a comparison its retired challenger can never supply.
  test(`HOK-3563 replay: the gate and the resolver read the ${at} abort artifact`, async (t) => {
    const repoDir = abortWorld(t, { at });
    const { branch, pr } = ABORT_INCIDENT.rows[PAIR]!;
    const gate = await applyChallengePairGates([{
      pr: { number: Number(pr), title: 'primary', headRefName: branch!, createdAt: '2026-12-02T16:16:49Z', labels: [] },
      metadata: { challenge: true, challengePairId: PAIR },
    }], [], repoDir, { remoteBranches: [branch!, `${branch}-challenger`] });
    assert.deepEqual(gate.blocked.map((b) => b.reason), [`challenge:pair-unresolved:${ABORT_INCIDENT.expected.reason}`]);

    const resolved = await resolveUnresolvablePair({ pairId: PAIR, repoDir });
    assert.equal(resolved.status, 'resolved');
    assert.equal(resolved.reason, ABORT_INCIDENT.expected.reason);
    assert.equal(resolved.record.winner, ABORT_INCIDENT.expected.winner);
    assert.equal(resolved.record.terminalReason, ABORT_INCIDENT.expected.terminalReason);
  });
}

// protects: evidence of another arm or run, or a torn file, retiring a live challenger.
for (const [name, artifact] of [
  ['malformed', '{"reason": "termin'],
  ['without a reason', JSON.stringify({ ...ABORT_INCIDENT.artifact, reason: '' })],
  ['from another pair', JSON.stringify({ ...ABORT_INCIDENT.artifact, pairId: 'HOK-1' })],
  ['from the other arm', JSON.stringify({ ...ABORT_INCIDENT.artifact, role: 'primary' })],
  ['from an earlier run', JSON.stringify({ ...ABORT_INCIDENT.artifact, abortedAt: '2026-12-01T00:00:00Z' })],
] as const) {
  test(`HOK-3563: an abort artifact ${name} retires nothing`, (t) => {
    assert.equal(verdict(abortWorld(t, { artifact })), null);
  });
}

// protects: the artifact overriding a newer stamp on the row.
test('HOK-3563: the state stamp wins over the artifact', (t) => {
  const rows = structuredClone(ABORT_INCIDENT.rows);
  rows[`${PAIR}_c`]!.challengeAborted = 'terminal_stage_failure:sibling-stalled';
  const pair = loadWorkflowStateChallengeData(abortWorld(t, { rows })).taskStateByPair.get(PAIR);
  assert.equal(pair?.challenger?.challengeAborted, 'terminal_stage_failure:sibling-stalled');
  assert.equal(pair?.challenger?.challengeAbortedDetail, null);
});
