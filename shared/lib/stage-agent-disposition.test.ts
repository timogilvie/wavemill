/**
 * HOK-3386 — unit tests for the one stage-agent in-flight/settled decision.
 *
 * Every row below pins one behaviour the 2026-11-02 incident's replay
 * fixtures also exercise end-to-end; this file covers the pure decision and
 * the shallow IO reader.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import {
  decideStageAgentDisposition,
  evaluateStageAgentDisposition,
  gatherStageTaskProgress,
  readStageAgentLaunch,
  type StageAgentDispositionInput,
  type StageAgentProgress,
} from './stage-agent-disposition.ts';
import { appendOwnershipRow } from './session-ownership.ts';
import { setTerminalExecForTest } from './terminal-backend.ts';
import type { HookState } from './task-progress.ts';
import replay from '../../tests/fixtures/incidents/hok3475-evidence-retention.json' with { type: 'json' };

const LAUNCH_ISO = '2026-11-02T09:00:00.000Z';
const CURRENT = 'c0ffee0000000000000000000000000000000001';
const OTHER = 'c0ffee0000000000000000000000000000000002';

function stateDir(): string {
  return mkdtempSync(join(os.tmpdir(), 'stage-agent-disposition-'));
}

function writeBoundStageResult(dir: string, stage: 'planning' | 'coding' | 'review' | 'ready', attemptRef: { task_id: string; run_id: string; stage_attempt_id: string }, startedAt = LAUNCH_ISO): void {
  writeFileSync(join(dir, `.${stage}-result.json`), JSON.stringify({
    schemaVersion: '1.0', stage, status: 'running', agent: 'codex', model: 'test', startedAt, attemptRef,
    ...(stage === 'ready' ? { artifacts: { type: 'ready' } } : {}),
  }));
}

/**
 * A real git worktree with one commit at `commitIso` — exercises
 * `readLatestCommitAt` for real, unlike a bare `mkdtempSync` directory (where
 * `git log` fails and `latestCommitAt` is always null, silently skipping the
 * exact evidence path the reported 2026-11-05 stall's bug lives in).
 */
function worktreeWithCommit(commitIso: string): string {
  const dir = mkdtempSync(join(os.tmpdir(), 'stage-agent-disposition-wt-'));
  const env = {
    ...process.env,
    GIT_AUTHOR_DATE: commitIso,
    GIT_COMMITTER_DATE: commitIso,
  };
  execFileSync('git', ['init', '-q', dir], { encoding: 'utf-8' });
  execFileSync('git', ['-C', dir, 'config', 'user.email', 'test@example.com'], { encoding: 'utf-8' });
  execFileSync('git', ['-C', dir, 'config', 'user.name', 'Stage Agent Disposition Test'], { encoding: 'utf-8' });
  writeFileSync(join(dir, 'file.txt'), 'content\n', 'utf-8');
  execFileSync('git', ['-C', dir, 'add', 'file.txt'], { encoding: 'utf-8' });
  execFileSync('git', ['-C', dir, 'commit', '-q', '-m', 'coding phase commit'], { encoding: 'utf-8', env });
  return dir;
}

function baseInput(overrides: Partial<StageAgentDispositionInput> = {}): StageAgentDispositionInput {
  return {
    stage: 'review',
    stageStatus: 'running',
    hasCompletionArtifact: false,
    launch: {
      sessionRef: 'sess-1',
      harness: 'codex',
      launchedAt: LAUNCH_ISO,
      attemptId: 'review@abcdef#1762',
      kind: 'review',
      stage: 'review',
    },
    currentHead: CURRENT,
    launchHead: CURRENT,
    progress: {
      agentRecord: null,
      agentState: null,
      agentIdle: false,
      agentExited: null,
      agentBackgroundLive: null,
      blockingPrompt: null,
      stalled: false,
      ownedSessionIdleAt: null,
    },
    ...overrides,
  };
}

function hookRecord(state: HookState, agoSec: number, now = Date.parse('2026-11-02T10:00:00.000Z')): StageAgentProgress['agentRecord'] {
  return {
    state,
    event: 'PreToolUse',
    agent: 'claude',
    timestamp: Math.floor((now - agoSec * 1000) / 1000),
  };
}

// ── core decision cases ────────────────────────────────────────────────────

// protects: a non-running stage reading as in-flight (the decision only acts on `running`).
test('decision: stageStatus != running → inactive', () => {
  const d = decideStageAgentDisposition(baseInput({ stageStatus: 'completed' }));
  assert.equal(d.kind, 'inactive');
  assert.equal(d.reason, 'not-running');
});

// protects: planning awaiting_user being re-decided by the stage disposition instead of the approval gate.
test('decision: stageStatus == awaiting_user → inactive awaiting-approval', () => {
  const d = decideStageAgentDisposition(baseInput({ stage: 'planning', stageStatus: 'awaiting_user' }));
  assert.equal(d.kind, 'inactive');
  assert.equal(d.reason, 'awaiting-approval');
  assert.deepEqual(d.waitingOn, { kind: 'approval', detail: 'awaiting_user' });
});

// protects: a running stage with no launch row being decided as in-flight (the monitor should route it inactive).
test('decision: no launch row → inactive no-launch', () => {
  const d = decideStageAgentDisposition(baseInput({ launch: null }));
  assert.equal(d.kind, 'inactive');
  assert.equal(d.reason, 'no-launch');
});

// protects: advanced head decision bleeding into liveness (the monitor relies on advanced to clear a stale remediation).
test('decision: launch head behind current head → advanced', () => {
  const d = decideStageAgentDisposition(baseInput({ launchHead: OTHER, currentHead: CURRENT }));
  assert.equal(d.kind, 'advanced');
  assert.equal(d.reason, 'head-moved');
});

// protects: a failed probe being read as settled (must hold).
test('decision: null progress → in-flight progress-unavailable', () => {
  const d = decideStageAgentDisposition(baseInput({ progress: null }));
  assert.equal(d.kind, 'in-flight');
  assert.equal(d.reason, 'progress-unavailable');
  assert.equal(d.evidenceConfidence, 'unknown');
});

// protects: a recognised blocking prompt being held forever (the 2026-11-02 incident's trust prompt).
test('decision: blockingPrompt → settled blocking-prompt:<id>', () => {
  const d = decideStageAgentDisposition(baseInput({
    progress: {
      agentRecord: null,
      agentState: null,
      agentIdle: false,
      agentExited: null,
      agentBackgroundLive: null,
      blockingPrompt: { id: 'codex_daemon_version_mismatch', agent: 'codex', detail: 'cancel the menu' },
      stalled: false,
      ownedSessionIdleAt: null,
    },
  }));
  assert.equal(d.kind, 'settled');
  assert.equal(d.reason, 'blocking-prompt:codex_daemon_version_mismatch');
  assert.ok(d.blockingPrompt);
});

test('decision: Codex retirement chooser is ignored for a non-Codex stage launch', () => {
  const d = decideStageAgentDisposition(baseInput({
    launch: { ...baseInput().launch!, harness: 'claude-code' },
    progress: {
      agentRecord: null, agentState: null, agentIdle: false, agentExited: null,
      agentBackgroundLive: null,
      blockingPrompt: { id: 'codex_model_retirement', agent: 'codex', detail: 'chooser' },
      stalled: false, ownedSessionIdleAt: null,
    },
  }));
  assert.equal(d.blockingPrompt, null);
  assert.notEqual(d.reason, 'blocking-prompt:codex_model_retirement');
});

test('decision: Codex retirement chooser is ignored without a live Codex launch', () => {
  const d = decideStageAgentDisposition(baseInput({
    launch: undefined,
    progress: {
      agentRecord: null, agentState: null, agentIdle: false, agentExited: null,
      agentBackgroundLive: null,
      blockingPrompt: { id: 'codex_model_retirement', agent: 'codex', detail: 'stale chooser' },
      stalled: false, ownedSessionIdleAt: null,
    },
  }));
  assert.equal(d.blockingPrompt, null);
  assert.notEqual(d.reason, 'blocking-prompt:codex_model_retirement');
});

// protects: HOK-3137 — an idle agent with a live background task being replaced instead of waited on.
test('decision: agentBackgroundLive → in-flight background-work', () => {
  const d = decideStageAgentDisposition(baseInput({
    progress: {
      agentRecord: null,
      agentState: null,
      agentIdle: true,
      agentExited: null,
      agentBackgroundLive: true,
      blockingPrompt: null,
      stalled: false,
      ownedSessionIdleAt: null,
    },
  }));
  assert.equal(d.kind, 'in-flight');
  assert.equal(d.reason, 'background-work');
  assert.deepEqual(d.waitingOn, { kind: 'background' });
});

// protects: a fresh agent `working` hook being misread as idle.
test('decision: agent working at launch+30s → in-flight agent-working', () => {
  const now = Date.parse('2026-11-02T10:00:00.000Z');
  const d = decideStageAgentDisposition(baseInput({
    progress: {
      agentRecord: hookRecord('working', 30, now),
      agentState: 'working',
      agentIdle: false,
      agentExited: null,
      agentBackgroundLive: null,
      blockingPrompt: null,
      stalled: false,
      ownedSessionIdleAt: null,
    },
  }));
  assert.equal(d.kind, 'in-flight');
  assert.equal(d.reason, 'agent-working');
  assert.equal(d.evidenceConfidence, 'high');
});

// protects: HOK-3426 problem 1 — a real agent killed mid-tool leaves `working`
// from the PreToolUse it died in as its last hook. A recorded exit at/after
// that record must settle the stage, or a killed agent holds forever.
test('HOK-3426: a recorded exit at/after a `working` record settles agent-exited', () => {
  const now = Date.parse('2026-11-02T10:00:00.000Z');
  const record = hookRecord('working', 30, now); // 2026-11-02T09:59:30Z
  const d = decideStageAgentDisposition(baseInput({
    progress: {
      agentRecord: record,
      agentState: 'working',
      agentIdle: false,
      agentExited: { at: '2026-11-02T09:59:45.000Z', source: 'launcher' },
      agentBackgroundLive: null,
      blockingPrompt: null,
      stalled: false,
      ownedSessionIdleAt: null,
    },
  }));
  assert.equal(d.kind, 'settled');
  assert.equal(d.reason, 'agent-exited');
  assert.equal(d.evidenceConfidence, 'high');
});

// protects: a stale exit record ending a working agent — the record is newer
// than the exit, so the live agent still holds.
test('HOK-3426: a `working` record newer than the exit keeps in-flight agent-working', () => {
  const now = Date.parse('2026-11-02T10:00:00.000Z');
  const d = decideStageAgentDisposition(baseInput({
    progress: {
      agentRecord: hookRecord('working', 30, now), // 09:59:30, newer than the exit
      agentState: 'working',
      agentIdle: false,
      agentExited: { at: '2026-11-02T09:59:15.000Z', source: 'launcher' },
      agentBackgroundLive: null,
      blockingPrompt: null,
      stalled: false,
      ownedSessionIdleAt: null,
    },
  }));
  assert.equal(d.kind, 'in-flight');
  assert.equal(d.reason, 'agent-working');
});

// protects: a hook record and an exit in the SAME second (hook timestamps are
// epoch seconds) being read as "record is newer", which would hold a killed
// agent until the stall clock.
test('HOK-3426: an exit in the same second as the record still settles agent-exited', () => {
  const now = Date.parse('2026-11-02T10:00:00.000Z');
  const d = decideStageAgentDisposition(baseInput({
    progress: {
      agentRecord: hookRecord('working', 30, now), // epoch second of 09:59:30
      agentState: 'working',
      agentIdle: false,
      agentExited: { at: '2026-11-02T09:59:30.900Z', source: 'launcher' },
      agentBackgroundLive: null,
      blockingPrompt: null,
      stalled: false,
      ownedSessionIdleAt: null,
    },
  }));
  assert.equal(d.kind, 'settled');
  assert.equal(d.reason, 'agent-exited');
});

// protects: a live `approval-needed` wait being settled by an exit fact that
// predates it (the operator answered and the agent resumed).
test('HOK-3426: an exit before a `approval-needed` record does not settle the wait', () => {
  const now = Date.parse('2026-11-02T10:00:00.000Z');
  const d = decideStageAgentDisposition(baseInput({
    progress: {
      agentRecord: hookRecord('approval-needed', 30, now),
      agentState: 'approval-needed',
      agentIdle: false,
      agentExited: { at: '2026-11-02T09:59:00.000Z', source: 'controller-termination' },
      agentBackgroundLive: null,
      blockingPrompt: null,
      stalled: false,
      ownedSessionIdleAt: null,
    },
  }));
  assert.equal(d.kind, 'in-flight');
  assert.equal(d.reason, 'agent-approval-needed');
  assert.deepEqual(d.waitingOn, { kind: 'approval', detail: 'approval-needed' });
});

// protects: an agent idle record being ignored so a review stage with no verdict holds forever.
test('decision: agent idle after launch → settled agent-idle-after-launch', () => {
  const now = Date.parse('2026-11-02T10:00:00.000Z');
  const d = decideStageAgentDisposition(baseInput({
    progress: {
      agentRecord: { state: 'idle', event: 'Stop', agent: 'claude', timestamp: Math.floor((now - 60 * 1000) / 1000) },
      agentState: null,
      agentIdle: true,
      agentExited: null,
      agentBackgroundLive: null,
      blockingPrompt: null,
      stalled: false,
      ownedSessionIdleAt: null,
    },
  }));
  assert.equal(d.kind, 'settled');
  assert.equal(d.reason, 'agent-idle-after-launch');
  assert.equal(d.evidenceConfidence, 'high');
});

// protects: a Codex rollout task_complete being ignored because Codex has no hook adapter.
test('decision: owned-session idle after launch → settled agent-idle-after-launch', () => {
  const d = decideStageAgentDisposition(baseInput({
    progress: {
      agentRecord: null,
      agentState: null,
      agentIdle: true,
      agentExited: null,
      agentBackgroundLive: null,
      blockingPrompt: null,
      stalled: false,
      ownedSessionIdleAt: '2026-11-02T09:42:00.000Z',
    },
  }));
  assert.equal(d.kind, 'settled');
  assert.equal(d.reason, 'agent-idle-after-launch');
  assert.equal(d.evidenceConfidence, 'high');
});

// protects: a stale pre-launch owned-session idle counting as this launch's idle.
test('decision: owned-session idle BEFORE launch is ignored', () => {
  const d = decideStageAgentDisposition(baseInput({
    progress: {
      agentRecord: null,
      agentState: null,
      agentIdle: false,
      agentExited: null,
      agentBackgroundLive: null,
      blockingPrompt: null,
      stalled: false,
      ownedSessionIdleAt: '2026-11-02T08:00:00.000Z',
    },
  }));
  assert.equal(d.kind, 'in-flight');
  assert.equal(d.reason, 'awaiting-agent-evidence');
});

// protects: a 30m silent stage never reaching settled (the 2026-11-02 incident's symptom).
test('decision: stalled → settled agent-stalled', () => {
  const d = decideStageAgentDisposition(baseInput({
    progress: {
      agentRecord: null,
      agentState: null,
      agentIdle: false,
      agentExited: null,
      agentBackgroundLive: null,
      blockingPrompt: null,
      stalled: true,
      ownedSessionIdleAt: null,
    },
  }));
  assert.equal(d.kind, 'settled');
  assert.equal(d.reason, 'agent-stalled');
  assert.equal(d.evidenceConfidence, 'high');
});

// protects: a recorded exit fact being held in-flight by the default fallthrough.
test('decision: agentExited (terminal-backend) → settled agent-exited', () => {
  const d = decideStageAgentDisposition(baseInput({
    progress: {
      agentRecord: null,
      agentState: null,
      agentIdle: false,
      agentExited: { at: '2026-11-02T09:30:00.000Z', source: 'terminal-backend' },
      agentBackgroundLive: null,
      blockingPrompt: null,
      stalled: false,
      ownedSessionIdleAt: null,
    },
  }));
  assert.equal(d.kind, 'settled');
  assert.equal(d.reason, 'agent-exited');
  assert.equal(d.evidenceConfidence, 'high');
});

// protects: HOK-3359 controller-termination exit facts settling a stage.
test('decision: agentExited (controller-termination) → settled agent-exited', () => {
  const d = decideStageAgentDisposition(baseInput({
    progress: {
      agentRecord: null,
      agentState: null,
      agentIdle: false,
      agentExited: { at: '2026-11-02T09:30:00.000Z', source: 'controller-termination' },
      agentBackgroundLive: null,
      blockingPrompt: null,
      stalled: false,
      ownedSessionIdleAt: null,
    },
  }));
  assert.equal(d.kind, 'settled');
  assert.equal(d.reason, 'agent-exited');
  assert.equal(d.evidenceConfidence, 'high');
});

// protects: HOK-3747 — a controller-termination exit fact's reason (e.g.
// "operator-quit", from stage_agent_teardown's quit path) surfaces on the
// disposition as exitedReason, so _restore_inflight_task_window_if_missing
// can read it without re-deriving the reason itself.
test('decision: agentExited (controller-termination, with reason) surfaces exitedReason', () => {
  const d = decideStageAgentDisposition(baseInput({
    progress: {
      agentRecord: null,
      agentState: null,
      agentIdle: false,
      agentExited: { at: '2026-11-02T09:30:00.000Z', source: 'controller-termination', reason: 'operator-quit' },
      agentBackgroundLive: null,
      blockingPrompt: null,
      stalled: false,
      ownedSessionIdleAt: null,
    },
  }));
  assert.equal(d.kind, 'settled');
  assert.equal(d.reason, 'agent-exited');
  assert.equal(d.exitedSource, 'controller-termination');
  assert.equal(d.exitedReason, 'operator-quit');
});

// protects: an exit fact with no reason (the pre-HOK-3747 shape, or any
// controller termination that never records one) must never fabricate one.
test('decision: agentExited with no reason leaves exitedReason unset', () => {
  const d = decideStageAgentDisposition(baseInput({
    progress: {
      agentRecord: null,
      agentState: null,
      agentIdle: false,
      agentExited: { at: '2026-11-02T09:30:00.000Z', source: 'controller-termination' },
      agentBackgroundLive: null,
      blockingPrompt: null,
      stalled: false,
      ownedSessionIdleAt: null,
    },
  }));
  assert.equal(d.exitedReason, undefined);
});

// protects: the reported 2026-11-05 stall — a live reviewer whose pane
// descendant count read false must never be settled as exited and relaunched
// through stage-failure-review. No exit fact means no high-confidence settle.
test('HOK-3426: pane descendant count false alone never settles agent-exited', () => {
  const progress: StageAgentProgress = {
    agentRecord: null,
    agentState: null,
    agentIdle: false,
    agentExited: null,
    agentBackgroundLive: null,
    blockingPrompt: null,
    stalled: false,
    ownedSessionIdleAt: null,
  };
  // A fresh, still-live stage holds (no evidence yet) rather than settling.
  const held = decideStageAgentDisposition(baseInput({ progress }));
  assert.equal(held.kind, 'in-flight');
  assert.equal(held.reason, 'awaiting-agent-evidence');

  // Once the stall clock fires, the stage settles as STALLED — which routes
  // through the failure policy — never as `agent-exited`.
  const stalled = decideStageAgentDisposition(baseInput({
    progress: { ...progress, stalled: true },
  }));
  assert.equal(stalled.kind, 'settled');
  assert.equal(stalled.reason, 'agent-stalled');
});

// ── HOK-3277 inputs shape ──────────────────────────────────────────────────

// protects: finished-but-unconsumed (status=completed) being decided as settled.
test('HOK-3277: stageStatus=completed is inactive and hasResultVerdict exposed', () => {
  const d = decideStageAgentDisposition(baseInput({
    stage: 'review',
    stageStatus: 'completed',
    hasCompletionArtifact: true,
  }));
  assert.equal(d.kind, 'inactive');
  assert.equal(d.hasCompletionArtifact, true);
});

// protects: stopped-without-result being read as settled with hasResultVerdict false.
test('HOK-3277: stopped-without-result exposes hasResultVerdict=false', () => {
  const d = decideStageAgentDisposition(baseInput({
    stage: 'review',
    hasCompletionArtifact: false,
    progress: {
      agentRecord: null,
      agentState: null,
      agentIdle: true,
      agentExited: null,
      agentBackgroundLive: null,
      blockingPrompt: null,
      stalled: false,
      ownedSessionIdleAt: '2026-11-02T09:42:00.000Z',
    },
  }));
  assert.equal(d.kind, 'settled');
  assert.equal(d.hasCompletionArtifact, false);
});

// protects: insufficient evidence replacing a running stage (must hold).
test('HOK-3277: insufficient evidence → in-flight evidenceConfidence unknown', () => {
  const d = decideStageAgentDisposition(baseInput({ progress: null }));
  assert.equal(d.kind, 'in-flight');
  assert.equal(d.evidenceConfidence, 'unknown');
});

// protects: agent long legitimate background work being replaced for elapsed age.
test('HOK-3277: long legitimate background work → in-flight waitingOn.background', () => {
  const d = decideStageAgentDisposition(baseInput({
    progress: {
      agentRecord: null,
      agentState: null,
      agentIdle: true,
      agentExited: null,
      agentBackgroundLive: true,
      blockingPrompt: null,
      stalled: false,
      ownedSessionIdleAt: null,
    },
  }));
  assert.equal(d.kind, 'in-flight');
  assert.deepEqual(d.waitingOn, { kind: 'background' });
});

// protects: a legitimate approval-needed wait escalating as a terminal.
test('HOK-3277: approval-needed → in-flight waitingOn.approval', () => {
  const now = Date.parse('2026-11-02T10:00:00.000Z');
  const d = decideStageAgentDisposition(baseInput({
    progress: {
      agentRecord: { state: 'approval-needed', event: 'Notification', agent: 'claude', timestamp: Math.floor((now - 30 * 1000) / 1000) },
      agentState: 'approval-needed',
      agentIdle: false,
      agentExited: null,
      agentBackgroundLive: null,
      blockingPrompt: null,
      stalled: false,
      ownedSessionIdleAt: null,
    },
  }));
  assert.equal(d.kind, 'in-flight');
  assert.deepEqual(d.waitingOn, { kind: 'approval', detail: 'approval-needed' });
});

// ── launch reader against real state ──────────────────────────────────────

// protects: a stage disposition driven by a conflicting kind's launch time.
test('readStageAgentLaunch: picks newest launch row for the stage (review only)', () => {
  const dir = stateDir();
  try {
    const bound = { task_id: 'HOK-TEST', run_id: '019b4a65-7b3a-7e28-b671-47f6f431c216', stage_attempt_id: '019b4a65-7b3a-7e28-b671-47f6f431c217' };
    appendOwnershipRow(dir, { sessionRef: 'old', harness: 'claude-code', kind: 'review', model: 'm', launchedAt: '2026-11-02T08:00:00.000Z' });
    appendOwnershipRow(dir, { sessionRef: 'new', harness: 'codex', kind: 'review', model: 'm', launchedAt: '2026-11-02T09:00:00.000Z', attemptRef: bound });
    appendOwnershipRow(dir, { sessionRef: 'coding', harness: 'claude-code', kind: 'coding', model: 'm', launchedAt: '2026-11-02T09:30:00.000Z' });
    writeBoundStageResult(dir, 'review', bound);
    const launch = readStageAgentLaunch(dir, 'review', bound);
    assert.ok(launch);
    assert.equal(launch!.sessionRef, 'new');
    assert.equal(launch!.harness, 'codex');
    assert.equal(launch!.kind, 'review');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// protects: a stage with no matching row leaking in-flight through the launch reader.
test('readStageAgentLaunch: returns null when no row matches', () => {
  const dir = stateDir();
  try {
    assert.equal(readStageAgentLaunch(dir, 'review', null), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// protects (HOK-3447): a repair launch that reused the legacy deterministic
// runtime ref being collapsed into the launch it repaired — the HOK-3325 Ready
// stall, where disposition read the old row and never saw the repair.
test('readStageAgentLaunch: a repair sharing a sessionRef is still the newest launch', () => {
  const dir = stateDir();
  try {
    const bound = { task_id: 'HOK-1', run_id: '019b4a65-7b3a-7e28-b671-47f6f431c216', stage_attempt_id: '019b4a65-7b3a-7e28-b671-47f6f431c218' };
    appendOwnershipRow(dir, { sessionRef: 'wm-coding-HOK-1', harness: 'native', kind: 'native-arm', stage: 'coding', model: 'm', launchedAt: '2026-11-16T10:00:00.000Z' });
    appendOwnershipRow(dir, { sessionRef: 'wm-coding-HOK-1', harness: 'native', kind: 'ready-remediation', model: 'm', launchedAt: '2026-11-16T10:10:00.000Z', attemptRef: bound });
    writeBoundStageResult(dir, 'ready', bound);
    const launch = readStageAgentLaunch(dir, 'ready-remediation', bound);
    assert.ok(launch);
    assert.equal(launch!.sessionRef, 'wm-coding-HOK-1');
    assert.equal(launch!.launchedAt, '2026-11-16T10:10:00.000Z');
    assert.equal(launch!.kind, 'ready-remediation');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── HOK-3422: gather anchors stall clock off ownership launchedAt ─────────────
//
// The 2026-11-05 incident: the Ready remediation agent died but the controller
// kept rewriting `.ready-result.json` on every tick (per-tick CI refresh). Pre-
// fix the stage-result mtime moved `lastProgressAt` forward on every tick and
// `stalled` never fired. These tests pin the new invariant: a running stage
// result whose mtime advances every tick, with NO agent transcript events
// after launch, reports `stalled=true` after the stall threshold.

test('HOK-3422: gatherStageTaskProgress — per-tick stage-result rewrite without agent evidence → stalled after threshold', () => {
  const dir = stateDir();
  try {
    // Launch happened 45 minutes before "now".
    const launchIso = '2026-11-05T12:00:00.000Z';
    const now = new Date('2026-11-05T12:45:00.000Z');
    const bound = { task_id: 'HOK-TEST-3422', run_id: '019b4a65-7b3a-7e28-b671-47f6f431c216', stage_attempt_id: '019b4a65-7b3a-7e28-b671-47f6f431c219' };
    appendOwnershipRow(dir, {
      sessionRef: 'remediation-sess',
      harness: 'claude-code',
      kind: 'ready-remediation',
      model: 'claude-sonnet-5',
      launchedAt: launchIso,
      cwd: '/tmp/nonexistent-cwd',
      attemptRef: bound,
    });
    writeBoundStageResult(dir, 'ready', bound, launchIso);
    const progress = gatherStageTaskProgress({
      issue: 'HOK-TEST-3422',
      session: 'wavemill',
      worktree: dir,
      stateDir: dir,
      stage: 'ready-remediation',
      boundAttemptRef: bound,
      // Stage result status is 'running'. Its finishedAt is pushed forward
      // on every tick by the controller's CI refresh — exactly the incident.
      stageResult: {
        startedAt: launchIso,
        finishedAt: '2026-11-05T12:44:30.000Z', // 30s before "now"
      } as unknown as Parameters<typeof gatherStageTaskProgress>[0]['stageResult'],
      now,
    });
    // HOK-3422: no agent-written evidence; the stall clock anchors to the
    // ownership launchedAt (45m ago) and fires past the 30m threshold.
    assert.equal(progress.lastProgressAt, null,
      'controller stage-result timestamps must not become lastProgressAt');
    assert.equal(progress.stalled, true,
      'ready remediation should be reported stalled 45m past launch with no agent evidence');
    // lastTransitionAt still exposes the controller's newest move, so dash-
    // board strings do not go null for a healthy controller-owned wait.
    assert.ok(progress.lastTransitionAt !== null,
      'lastTransitionAt should carry the newest controller-authored timestamp');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('HOK-3422: gatherStageTaskProgress — no launch row + no agent evidence → never stalled', () => {
  const dir = stateDir();
  try {
    const now = new Date('2026-11-05T12:45:00.000Z');
    const progress = gatherStageTaskProgress({
      issue: 'HOK-TEST-3422',
      session: 'wavemill',
      worktree: dir,
      stateDir: dir,
      stage: 'ready-remediation',
      stageResult: null,
      boundAttemptRef: null,
      now,
    });
    assert.equal(progress.stalled, false,
      'no launch row → no stall-clock anchor → never stalled (healthy controller-owned wait)');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// protects: a Ready CI wait with no remediation agent ever launched, where
// the task worktree is a REAL git checkout carrying a stale commit from the
// coding/review phase (hours old) — the exact production shape. Before the
// fix, `readLatestCommitAt` returned that old commit, and the evidence
// filters admitted it unconditionally whenever `launchMs` was null, tripping
// a false stall on a healthy wait.
test('HOK-3422: gatherStageTaskProgress — stale coding-phase commit in the real worktree is never admitted without a launch row', () => {
  const wt = worktreeWithCommit('2026-11-05T09:00:00.000Z'); // 3h45m before "now"
  const dir = stateDir();
  try {
    const now = new Date('2026-11-05T12:45:00.000Z');
    const progress = gatherStageTaskProgress({
      issue: 'HOK-TEST-3422',
      session: 'wavemill',
      worktree: wt,
      stateDir: dir,
      stage: 'ready-remediation',
      stageResult: null,
      boundAttemptRef: null,
      now,
    });
    assert.equal(progress.lastProgressAt, null,
      'a stale coding-phase commit must not be admitted as progress with no launch row');
    assert.equal(progress.stalled, false,
      'no launch row → no stall-clock anchor → never stalled, even with an old commit in the worktree');
  } finally {
    rmSync(wt, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── HOK-3426: the one agent-exited fact ────────────────────────────────────

// protects: the coding pane's quarantine being read as the review stage's
// exit (the reported 2026-11-05 stall class), and the task row's recorded slot
// being the only terminal-backend source.
test('HOK-3426: gatherStageTaskProgress scopes the exit fact to the stage and attempt', () => {
  const dir = stateDir();
  const terminateCalls: string[][] = [];
  try {
    const launchIso = '2026-11-05T12:03:00.000Z';
    const now = new Date('2026-11-05T12:03:21.000Z');
    const bound = { task_id: 'HOK-TEST-3426', run_id: '019b4a65-7b3a-7e28-b671-47f6f431c216', stage_attempt_id: '019b4a65-7b3a-7e28-b671-47f6f431c220' };
    appendOwnershipRow(dir, {
      sessionRef: 'review-sess',
      harness: 'claude-code',
      kind: 'review',
      model: 'claude-sonnet-5',
      launchedAt: launchIso,
      cwd: '/tmp/nonexistent-cwd',
      attemptRef: bound,
    });
    writeBoundStageResult(dir, 'review', bound, launchIso);
    // The coding pane was quarantined one minute BEFORE the review launch.
    const codingTs = Math.floor(Date.parse('2026-11-05T12:02:00.000Z') / 1000);
    writeFileSync(join(dir, '.terminal-history.jsonl'), JSON.stringify({
      archivedAt: '2026-11-05T12:02:00.000Z', reason: 'completed-coding-pane-quarantine', session: 's', issue: 'HOK-TEST-3426',
      payload: { state: 'idle', event: 'controller_termination', writer: 'controller', kind: 'controller-termination', phase: 'coding', timestamp: codingTs },
    }) + '\n');
    // The task row's recorded slot is alive (pane_dead=0).
    setTerminalExecForTest({
      sync(args) {
        terminateCalls.push([...args]);
        if (args[0] === 'list-panes') return { ok: true, stdout: '0\n' };
        return { ok: false, stdout: '' };
      },
      async async(args) {
        return this.sync(args);
      },
    });

    const live = gatherStageTaskProgress({
      issue: 'HOK-TEST-3426', session: 'wavemill', worktree: dir, stateDir: dir,
      stage: 'review', stageResult: null, boundAttemptRef: bound, now,
      task: { windowId: '@review-live' } as never,
    });
    assert.equal(live.agentExited, null,
      'a coding-phase termination + a live review slot is not a review exit');
    assert.ok(terminateCalls.some((args) => args.includes('@review-live')),
      'the exit probe reads the task row window handle');

    // The launched review slot itself reports dead → the one exit fact.
    setTerminalExecForTest({
      sync(args) {
        if (args[0] === 'list-panes') return { ok: true, stdout: '1\n' };
        return { ok: false, stdout: '' };
      },
      async async(args) {
        return this.sync(args);
      },
    });
    const dead = gatherStageTaskProgress({
      issue: 'HOK-TEST-3426', session: 'wavemill', worktree: dir, stateDir: dir,
      stage: 'review', stageResult: null, boundAttemptRef: bound, now,
      task: { windowId: '@review-dead' } as never,
    });
    assert.equal(dead.agentExited?.source, 'terminal-backend');

    // The old session ended on restart: its exact recorded window is absent,
    // even though there is no pane left whose dead flag can be read.
    setTerminalExecForTest({
      sync(args) {
        if (args[0] === 'list-windows') return { ok: true, stdout: '@mill|mill\n' };
        return { ok: false, stdout: '' };
      },
      async(args) {
        return this.sync(args);
      },
    });
    const missing = gatherStageTaskProgress({
      issue: 'HOK-TEST-3426', session: 'wavemill', worktree: dir, stateDir: dir,
      stage: 'review', stageResult: null, boundAttemptRef: bound, now,
      task: { windowId: '@review-gone' } as never,
    });
    assert.equal(missing.agentExited?.source, 'terminal-backend',
      'a known launched stage with an absent exact window is an exit fact');
  } finally {
    setTerminalExecForTest(null);
    rmSync(dir, { recursive: true, force: true });
  }
});

// protects: an agent that writes its completion marker and exits while the
// (slow) progress gather is running being read as "exited with no result" and
// relaunched over finished work — the agent-idle-background-job CI failure.
test('running stages without a bound launch stay held instead of being treated as no-launch', () => {
  const dir = stateDir();
  try {
    const live = { task_id: 'HOK-TEST', run_id: '019b4a65-7b3a-7e28-b671-47f6f431c216', stage_attempt_id: '019b4a65-7b3a-7e28-b671-47f6f431c221' };
    const foreign = { ...live, task_id: 'AUTO-1', run_id: '019b4a65-7b3a-7e28-b671-47f6f431c218', stage_attempt_id: '019b4a65-7b3a-7e28-b671-47f6f431c219' };
    appendOwnershipRow(dir, { sessionRef: 'foreign', harness: 'codex', kind: 'coding', model: 'm', launchedAt: LAUNCH_ISO, attemptRef: foreign });
    writeFileSync(join(dir, '.coding-result.json'), JSON.stringify({
      stage: 'coding', status: 'running', startedAt: LAUNCH_ISO, finishedAt: null, agent: 'codex', model: 'm', notes: '',
    }));
    const noBoundAttempt = evaluateStageAgentDisposition({
      stateDir: dir, stage: 'coding', stageResult: { status: 'running', startedAt: LAUNCH_ISO, artifacts: {} },
      currentHead: CURRENT, launchHead: CURRENT, boundAttemptRef: null, getProgress: () => { throw new Error('must not gather unanchored evidence'); },
    });
    assert.equal(noBoundAttempt.kind, 'in-flight');
    assert.equal(noBoundAttempt.reason, 'attempt-unbound');

    writeBoundStageResult(dir, 'coding', live);
    const missingBoundLaunch = evaluateStageAgentDisposition({
      stateDir: dir, stage: 'coding', stageResult: { status: 'running', startedAt: LAUNCH_ISO, artifacts: {} },
      currentHead: CURRENT, launchHead: CURRENT, boundAttemptRef: live, getProgress: () => { throw new Error('must not gather without the bound launch'); },
    });
    assert.equal(missingBoundLaunch.kind, 'in-flight');
    assert.equal(missingBoundLaunch.reason, 'bound-launch-unavailable');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('evaluateStageAgentDisposition judges the exit against a completion marker read after the gather', () => {
  const dir = stateDir();
  try {
    const bound = { task_id: 'HOK-TEST', run_id: '019b4a65-7b3a-7e28-b671-47f6f431c216', stage_attempt_id: '019b4a65-7b3a-7e28-b671-47f6f431c221' };
    appendOwnershipRow(dir, { sessionRef: 'coding-sess', harness: 'claude-code', kind: 'coding', model: 'm', launchedAt: LAUNCH_ISO, attemptRef: bound });
    writeBoundStageResult(dir, 'coding', bound);
    const marker = join(dir, '.coding-complete');
    const exitedProgress: StageAgentProgress = {
      ...baseInput().progress!,
      agentExited: { at: new Date(Date.parse(LAUNCH_ISO) + 60_000).toISOString(), source: 'launcher' },
    };

    // The agent finishes during the gather: marker first, then its exit.
    let observedSession: string | undefined;
    const finishedDuringGather = evaluateStageAgentDisposition({
      stateDir: dir,
      stage: 'coding',
      stageResult: { status: 'running', startedAt: LAUNCH_ISO, artifacts: {} },
      currentHead: CURRENT,
      launchHead: CURRENT,
      boundAttemptRef: bound,
      completionMarkerPath: marker,
      getProgress: ({ stageLaunch }) => {
        observedSession = stageLaunch?.sessionRef;
        writeFileSync(marker, '{"stage":"coding","confidence":"high"}');
        return exitedProgress;
      },
    });
    assert.equal(observedSession, 'coding-sess');
    assert.equal(finishedDuringGather.kind, 'settled');
    assert.equal(finishedDuringGather.reason, 'agent-exited');
    assert.equal(finishedDuringGather.hasCompletionArtifact, true);

    // HOK-3688: an empty marker cannot keep a settled agent in flight.
    writeFileSync(marker, '');
    const invalid = evaluateStageAgentDisposition({
      stateDir: dir, stage: 'coding', currentHead: CURRENT, launchHead: CURRENT,
      stageResult: { status: 'running', startedAt: LAUNCH_ISO, artifacts: {} },
      boundAttemptRef: bound, completionMarkerPath: marker, getProgress: () => exitedProgress,
    });
    assert.equal(invalid.kind, 'settled');
    assert.equal(invalid.hasCompletionArtifact, false);

    // Control: an agent that exits without ever writing the marker has no result.
    rmSync(marker);
    const exitedWithoutResult = evaluateStageAgentDisposition({
      stateDir: dir,
      stage: 'coding',
      stageResult: { status: 'running', startedAt: LAUNCH_ISO, artifacts: {} },
      currentHead: CURRENT,
      launchHead: CURRENT,
      boundAttemptRef: bound,
      completionMarkerPath: marker,
      getProgress: () => exitedProgress,
    });
    assert.equal(exitedWithoutResult.kind, 'settled');
    assert.equal(exitedWithoutResult.hasCompletionArtifact, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// protects: CI review writes a terminal JSON result during the liveness probe,
// then exits; the stale running snapshot must not overwrite it as interrupted.
test('rechecks validated review JSON after progress gathering before judging agent exit', () => {
  const dir = stateDir();
  try {
    const bound = { task_id: 'HOK-TEST', run_id: '019b4a65-7b3a-7e28-b671-47f6f431c216', stage_attempt_id: '019b4a65-7b3a-7e28-b671-47f6f431c222' };
    appendOwnershipRow(dir, { sessionRef: 'review-sess', harness: 'claude-code', kind: 'review', model: 'm', launchedAt: replay.reviewCompletionRace.startedAt, attemptRef: bound });
    writeBoundStageResult(dir, 'review', bound, replay.reviewCompletionRace.startedAt);
    assert.ok(readStageAgentLaunch(dir, 'review', bound), 'the fixture has a schema-valid bound launch');
    for (const valid of [true, false]) {
      writeBoundStageResult(dir, 'review', bound, replay.reviewCompletionRace.startedAt);
      const disposition = evaluateStageAgentDisposition({
        stateDir: dir, stage: 'review', currentHead: CURRENT, launchHead: CURRENT,
        boundAttemptRef: bound,
        stageResult: { status: 'running', startedAt: replay.reviewCompletionRace.startedAt, artifacts: {} },
        getProgress: () => {
          writeFileSync(join(dir, '.review-result.json'), JSON.stringify(valid ? {
            stage: 'review', status: 'completed', startedAt: replay.reviewCompletionRace.startedAt,
            finishedAt: replay.reviewCompletionRace.finishedAt, agent: 'claude', model: 'm', notes: 'ready',
            artifacts: { type: 'review', verdict: 'ready', prNumber: 1 },
          } : { stage: 'review', status: 'completed', startedAt: 42 }));
          return { ...baseInput().progress!, agentExited: { at: replay.reviewCompletionRace.finishedAt, source: 'launcher' } };
        },
      });
      assert.equal(disposition.hasCompletionArtifact, valid, 'only validated terminal results count');
      assert.equal(disposition.kind, valid ? 'inactive' : 'settled');
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// HOK-3801: pins the pure decision function's equality check in isolation —
// `launchHead === currentHead` must not return `advanced`, which is what
// `recordRemediationHandoff` relies on once it rewrites `remediationLaunchHead`
// to the published head. This test drives `decideStageAgentDisposition`
// directly with the launch head pre-set, so it does not exercise
// `recordRemediationHandoff`'s own read/write path; that end-to-end coverage
// (seeding `.ready-result.json`, calling `recordRemediationHandoff`, then
// re-evaluating) lives in `shared/lib/ready-remediation-disposition.test.ts`'s
// "recordRemediationHandoff (ci)" and "(conflict)" tests.
test('ready remediation: published head is not re-published (HOK-3801 regression)', () => {
  const dir = stateDir();
  try {
    const originalHead = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const remediatedHead = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
    const bound = { task_id: 'HOK-3801', run_id: '019b4a65-7b3a-7e28-b671-47f6f431c299', stage_attempt_id: '019b4a65-7b3a-7e28-b671-47f6f431c300' };

    // Add ownership row for ready-remediation
    appendOwnershipRow(dir, {
      sessionRef: 'ready-sess',
      harness: 'claude-code',
      kind: 'ready-remediation',
      model: 'm',
      launchedAt: LAUNCH_ISO,
      attemptRef: bound,
    });

    // Seed a running ready result with remediation in progress
    writeFileSync(join(dir, '.ready-result.json'), JSON.stringify({
      schemaVersion: '1.0',
      stage: 'ready',
      status: 'running',
      agent: 'ready',
      model: 'ready',
      startedAt: LAUNCH_ISO,
      attemptRef: bound,
      artifacts: {
        type: 'ready',
        remediationLaunchHead: originalHead, // remediation started from originalHead
      },
    }));

    // First evaluation: remediation head has advanced from originalHead to remediatedHead
    const { kind: firstKind } = decideStageAgentDisposition({
      stage: 'ready-remediation',
      stageStatus: 'running',
      hasCompletionArtifact: false,
      launch: {
        sessionRef: 'ready-sess',
        harness: 'claude-code',
        launchedAt: LAUNCH_ISO,
        attemptId: 'ready@test#1',
        kind: 'ready-remediation',
      },
      currentHead: remediatedHead,
      launchHead: originalHead, // remediation started here
      progress: null,
    });
    assert.equal(firstKind, 'advanced', 'first evaluation: head-moved, needs publish');

    // After publishing/handing off the remediatedHead, the disposition should NOT
    // return 'advanced' anymore when currentHead equals the handed-off head.
    // This tests the fix in Step 2 of the plan.
    const { kind: secondKind } = decideStageAgentDisposition({
      stage: 'ready-remediation',
      stageStatus: 'running',
      hasCompletionArtifact: false,
      launch: {
        sessionRef: 'ready-sess',
        harness: 'claude-code',
        launchedAt: LAUNCH_ISO,
        attemptId: 'ready@test#1',
        kind: 'ready-remediation',
      },
      currentHead: remediatedHead,
      launchHead: originalHead,
      handedOffHead: remediatedHead, // recorded by recordRemediationHandoff
      progress: { agentExited: { at: LAUNCH_ISO, source: 'launcher' } } as StageAgentProgress,
    });
    // Even with the historical agent-exited fact, a consumed head is neither
    // `advanced` nor `settled`.
    assert.equal(secondKind, 'inactive', 'second evaluation: same head, already published, is consumed');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
