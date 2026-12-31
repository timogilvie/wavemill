import { describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { buildWorkflowState } from '../../tests/lib/task-builder.ts';
import { clearConfigCache } from './config.ts';
import {
  deriveMergeLabel,
  reconcileMergeLabels,
  reconcileMergeLabelsForPr,
  buildMergeLabelLiveState,
  readMergeLabelEvidence,
  findTaskInState,
  type MergeLabelTaskView,
  type MergeLabelLiveState,
  type MergeLabelDecision,
  type ReconcileMergeLabelsDeps,
} from './merge-labels.ts';
import {
  claimReadyHandoff,
  publishReadyHandoff,
  recordReadyChecked,
} from './ready-tend-handoff.ts';
import { writeTendAttemptFact } from './tend-attempt-fact.ts';
import type { BehindBaseDecision } from './promotion-controller.ts';

/** A `contains-base` decision at `headSha` (HOK-3796): the default "base is fine" fixture. */
function containsBaseAt(headSha: string): BehindBaseDecision {
  return { verdict: 'contains-base', headSha, baseRef: 'auto/integration', baseSha: 'integration-sha', reason: 'ancestor' };
}

describe('deriveMergeLabel', () => {
  const baseTask: MergeLabelTaskView = {
    prNumber: 123,
    headSha: 'abc123',
    phase: 'ready',
    featureDir: '/path/to/feature',
  };

  const basePr = {
    number: 123,
    labels: [] as string[],
    headSha: 'abc123',
  };

  const baseLiveState: MergeLabelLiveState = {
    prHeadSha: 'abc123',
    mergeable: 'MERGEABLE' as const,
    mergeStateStatus: 'CLEAN',
    statusCheckRollup: [
      { name: 'ci', conclusion: 'SUCCESS', status: 'COMPLETED' },
    ],
    readyAtHead: {
      verdict: 'ready' as const,
      sha: 'abc123',
    },
    handoffAtHead: {
      state: 'ready-published' as const,
      headSha: 'abc123',
      prNumber: 123,
    },
    baseCheck: containsBaseAt('abc123'),
  };

  describe('Rule 6b: head contains its base (HOK-3796, incident #2021)', () => {
    const behind = (headSha: string): BehindBaseDecision => ({
      verdict: 'behind', headSha, baseRef: 'auto/integration', baseSha: 'integration-sha', reason: 'not-ancestor',
    });

    it('does not label a green, MERGEABLE, handoff-published PR that is behind its base', () => {
      const result = deriveMergeLabel(baseTask, basePr, { ...baseLiveState, baseCheck: behind('abc123') });
      assert.deepEqual(result, { label: null, reason: 'behind-base' });
    });

    it('does not label when no decision exists or it was made at another head', () => {
      const none = { ...baseLiveState, baseCheck: undefined };
      assert.equal(deriveMergeLabel(baseTask, basePr, none).label, null);
      const stale = { ...baseLiveState, baseCheck: containsBaseAt('old-sha') };
      assert.deepEqual(deriveMergeLabel(baseTask, basePr, stale), { label: null, reason: 'base-check-pending' });
    });

    it('labels wm:ready once the head contains the base', () => {
      assert.equal(deriveMergeLabel(baseTask, basePr, baseLiveState).label, 'wm:ready');
    });
  });

  describe('Rule 0: recorded merge-blocking facts (HOK-3316)', () => {
    const tendAttempt = { phase: 'rebase' as const, headSha: 'abc123', baseSha: 'base-1' };

    it('blocks with tend-<phase>-failed while the attempt fact holds for this head and base', () => {
      for (const phase of ['rebase', 'checks', 'ready', 'merge', 'handoff', 'worktree'] as const) {
        const result = deriveMergeLabel(baseTask, basePr, {
          ...baseLiveState,
          integrationBaseSha: 'base-1',
          tendAttempt: { ...tendAttempt, phase },
        });
        assert.deepEqual(result, { label: 'wm:blocked', reason: `tend-${phase}-failed` });
      }
    });

    it('wins over GitHub MERGEABLE + green CI (the PR #1697 disagreement)', () => {
      // Without the fact this exact state is Rule 7 wm:ready.
      assert.deepEqual(deriveMergeLabel(baseTask, basePr, baseLiveState), { label: 'wm:ready' });
      const result = deriveMergeLabel(baseTask, basePr, { ...baseLiveState, integrationBaseSha: 'base-1', tendAttempt });
      assert.deepEqual(result, { label: 'wm:blocked', reason: 'tend-rebase-failed' });
    });

    it('wins over a mergeable=UNKNOWN or failing-CI verdict', () => {
      const unknown = deriveMergeLabel(baseTask, basePr, { ...baseLiveState, mergeable: 'UNKNOWN', integrationBaseSha: 'base-1', tendAttempt });
      assert.deepEqual(unknown, { label: 'wm:blocked', reason: 'tend-rebase-failed' });
      const red = deriveMergeLabel(baseTask, basePr, {
        ...baseLiveState,
        statusCheckRollup: [{ name: 'ci', conclusion: 'FAILURE', status: 'COMPLETED' }],
        integrationBaseSha: 'base-1',
        tendAttempt: { ...tendAttempt, phase: 'checks' },
      });
      assert.deepEqual(red, { label: 'wm:blocked', reason: 'tend-checks-failed' });
    });

    it('holds for the pushed head even before Ready re-runs there (keyed on the live PR head)', () => {
      const result = deriveMergeLabel(baseTask, { ...basePr, headSha: 'pushed' }, {
        ...baseLiveState,
        prHeadSha: 'pushed',
        integrationBaseSha: 'base-1',
        tendAttempt: { ...tendAttempt, phase: 'checks', headSha: 'pushed' },
      });
      assert.deepEqual(result, { label: 'wm:blocked', reason: 'tend-checks-failed' });
    });

    it('lapses on a new PR head', () => {
      const result = deriveMergeLabel(baseTask, basePr, {
        ...baseLiveState,
        integrationBaseSha: 'base-1',
        tendAttempt: { ...tendAttempt, headSha: 'older-head' },
      });
      assert.deepEqual(result, { label: 'wm:ready' });
    });

    it('lapses when the integration base moves, or cannot be resolved', () => {
      assert.deepEqual(
        deriveMergeLabel(baseTask, basePr, { ...baseLiveState, integrationBaseSha: 'base-2', tendAttempt }),
        { label: 'wm:ready' },
      );
      assert.deepEqual(deriveMergeLabel(baseTask, basePr, { ...baseLiveState, tendAttempt }), { label: 'wm:ready' });
    });

    it('blocks on a cross-PR revert guard verdict for this head only', () => {
      assert.deepEqual(
        deriveMergeLabel(baseTask, basePr, { ...baseLiveState, crossPrGuard: { status: 'blocked', headSha: 'abc123' } }),
        { label: 'wm:blocked', reason: 'cross-pr-guard' },
      );
      assert.deepEqual(
        deriveMergeLabel(baseTask, basePr, { ...baseLiveState, crossPrGuard: { status: 'blocked', headSha: 'older' } }),
        { label: 'wm:ready' },
      );
      assert.deepEqual(
        deriveMergeLabel(baseTask, basePr, { ...baseLiveState, crossPrGuard: { status: 'pass', headSha: 'abc123' } }),
        { label: 'wm:ready' },
      );
    });
  });

  describe('Rule 1: Live PR head ≠ task head', () => {
    it('returns null when PR head does not match task head', () => {
      const liveState: MergeLabelLiveState = {
        ...baseLiveState,
        prHeadSha: 'different',
      };
      const result = deriveMergeLabel(baseTask, basePr, liveState);
      assert.deepEqual(result, { label: null, reason: 'head-mismatch' });
    });

    it('proceeds when heads match', () => {
      const result = deriveMergeLabel(baseTask, basePr, baseLiveState);
      assert.equal(result.label, 'wm:ready');
    });
  });

  describe('Rule 2: Live PR head ≠ readyAtHead.sha', () => {
    it('returns null when readyAtHead is for a different head', () => {
      const liveState: MergeLabelLiveState = {
        ...baseLiveState,
        readyAtHead: {
          verdict: 'ready',
          sha: 'old-sha',
        },
      };
      const result = deriveMergeLabel(baseTask, basePr, liveState);
      assert.deepEqual(result, { label: null, reason: 'ready-evidence-stale' });
    });

    it('proceeds when readyAtHead matches PR head', () => {
      const result = deriveMergeLabel(baseTask, basePr, baseLiveState);
      assert.equal(result.label, 'wm:ready');
    });
  });

  describe('Rule 3: Ready verdict is errored or not-ready', () => {
    it('returns wm:blocked when ready verdict is errored', () => {
      const liveState: MergeLabelLiveState = {
        ...baseLiveState,
        readyAtHead: {
          verdict: 'errored',
          sha: 'abc123',
        },
      };
      const result = deriveMergeLabel(baseTask, basePr, liveState);
      assert.deepEqual(result, { label: 'wm:blocked', reason: 'ready-errored' });
    });

    it('returns wm:blocked when ready verdict is not-ready', () => {
      const liveState: MergeLabelLiveState = {
        ...baseLiveState,
        readyAtHead: {
          verdict: 'not-ready',
          sha: 'abc123',
        },
      };
      const result = deriveMergeLabel(baseTask, basePr, liveState);
      assert.deepEqual(result, { label: 'wm:blocked', reason: 'ready-not-ready' });
    });

    it('proceeds when ready verdict is ready', () => {
      const result = deriveMergeLabel(baseTask, basePr, baseLiveState);
      assert.equal(result.label, 'wm:ready');
    });
  });

  describe('Rule 4: Ready verdict is running or missing', () => {
    it('returns null when ready verdict is running', () => {
      const liveState: MergeLabelLiveState = {
        ...baseLiveState,
        readyAtHead: {
          verdict: 'running',
          sha: 'abc123',
        },
      };
      const result = deriveMergeLabel(baseTask, basePr, liveState);
      assert.deepEqual(result, { label: null, reason: 'ready-pending' });
    });

    it('returns null when readyAtHead is missing', () => {
      const liveState: MergeLabelLiveState = {
        ...baseLiveState,
        readyAtHead: undefined,
      };
      const result = deriveMergeLabel(baseTask, basePr, liveState);
      assert.deepEqual(result, { label: null, reason: 'ready-pending' });
    });

    it('proceeds when ready verdict is ready', () => {
      const result = deriveMergeLabel(baseTask, basePr, baseLiveState);
      assert.equal(result.label, 'wm:ready');
    });
  });

  describe('Rule 5: Ready is ready but merge state or CI is blocked', () => {
    it('returns wm:blocked when mergeStateStatus is BLOCKED', () => {
      const liveState: MergeLabelLiveState = {
        ...baseLiveState,
        mergeStateStatus: 'BLOCKED',
      };
      const result = deriveMergeLabel(baseTask, basePr, liveState);
      assert.deepEqual(result, { label: 'wm:blocked', reason: 'merge-state-blocked' });
    });

    it('returns wm:blocked when mergeStateStatus is DIRTY', () => {
      const liveState: MergeLabelLiveState = {
        ...baseLiveState,
        mergeStateStatus: 'DIRTY',
      };
      const result = deriveMergeLabel(baseTask, basePr, liveState);
      assert.deepEqual(result, { label: 'wm:blocked', reason: 'merge-state-dirty' });
    });

    it('returns wm:blocked when mergeStateStatus is UNKNOWN', () => {
      const liveState: MergeLabelLiveState = {
        ...baseLiveState,
        mergeStateStatus: 'UNKNOWN',
      };
      const result = deriveMergeLabel(baseTask, basePr, liveState);
      assert.deepEqual(result, { label: 'wm:blocked', reason: 'merge-state-unknown' });
    });

    it('returns wm:blocked when mergeable is CONFLICTING', () => {
      const liveState: MergeLabelLiveState = {
        ...baseLiveState,
        mergeable: 'CONFLICTING',
      };
      const result = deriveMergeLabel(baseTask, basePr, liveState);
      assert.deepEqual(result, { label: 'wm:blocked', reason: 'merge-conflict' });
    });

    it('returns wm:blocked when mergeable is UNKNOWN', () => {
      const liveState: MergeLabelLiveState = {
        ...baseLiveState,
        mergeable: 'UNKNOWN',
      };
      const result = deriveMergeLabel(baseTask, basePr, liveState);
      assert.deepEqual(result, { label: 'wm:blocked', reason: 'mergeable-unknown' });
    });

    it('returns wm:blocked when any check has FAILURE conclusion', () => {
      const liveState: MergeLabelLiveState = {
        ...baseLiveState,
        statusCheckRollup: [
          { name: 'ci', conclusion: 'SUCCESS', status: 'COMPLETED' },
          { name: 'lint', conclusion: 'FAILURE', status: 'COMPLETED' },
        ],
      };
      const result = deriveMergeLabel(baseTask, basePr, liveState);
      assert.deepEqual(result, { label: 'wm:blocked', reason: 'ci-failing' });
    });

    it('returns wm:blocked when any check is CANCELLED', () => {
      const liveState: MergeLabelLiveState = {
        ...baseLiveState,
        statusCheckRollup: [
          { name: 'ci', conclusion: 'CANCELLED', status: 'COMPLETED' },
        ],
      };
      const result = deriveMergeLabel(baseTask, basePr, liveState);
      assert.deepEqual(result, { label: 'wm:blocked', reason: 'ci-failing' });
    });

    it('returns wm:blocked when any check is TIMED_OUT', () => {
      const liveState: MergeLabelLiveState = {
        ...baseLiveState,
        statusCheckRollup: [
          { name: 'ci', conclusion: 'TIMED_OUT', status: 'COMPLETED' },
        ],
      };
      const result = deriveMergeLabel(baseTask, basePr, liveState);
      assert.deepEqual(result, { label: 'wm:blocked', reason: 'ci-failing' });
    });

    it('proceeds when all checks are successful', () => {
      const result = deriveMergeLabel(baseTask, basePr, baseLiveState);
      assert.equal(result.label, 'wm:ready');
    });
  });

  describe('Rule 6: Ready is ready but checks still pending', () => {
    it('returns null when any check is not COMPLETED', () => {
      const liveState: MergeLabelLiveState = {
        ...baseLiveState,
        statusCheckRollup: [
          { name: 'ci', conclusion: 'SUCCESS', status: 'COMPLETED' },
          { name: 'lint', conclusion: '', status: 'IN_PROGRESS' },
        ],
      };
      const result = deriveMergeLabel(baseTask, basePr, liveState);
      assert.deepEqual(result, { label: null, reason: 'checks-pending' });
    });

    it('proceeds when all checks are completed', () => {
      const result = deriveMergeLabel(baseTask, basePr, baseLiveState);
      assert.equal(result.label, 'wm:ready');
    });
  });

  describe('Rule 7: Ready is ready, all green, handoff exists', () => {
    it('returns wm:ready when all conditions met', () => {
      const result = deriveMergeLabel(baseTask, basePr, baseLiveState);
      assert.deepEqual(result, { label: 'wm:ready' });
    });

    it('returns null when handoff is missing', () => {
      const liveState: MergeLabelLiveState = {
        ...baseLiveState,
        handoffAtHead: undefined,
      };
      const result = deriveMergeLabel(baseTask, basePr, liveState);
      assert.deepEqual(result, { label: null, reason: 'no-handoff' });
    });

    it('returns null when handoff is at different head', () => {
      const liveState: MergeLabelLiveState = {
        ...baseLiveState,
        handoffAtHead: {
          state: 'ready-published',
          headSha: 'old-sha',
          prNumber: 123,
        },
      };
      const result = deriveMergeLabel(baseTask, basePr, liveState);
      assert.deepEqual(result, { label: null, reason: 'no-handoff' });
    });
  });

  describe('Rule 7: the handoff must be published (HOK-3450)', () => {
    it('derives no label from a checked handoff at the PR head', () => {
      const result = deriveMergeLabel(baseTask, basePr, {
        ...baseLiveState,
        handoffAtHead: { state: 'checked', headSha: 'abc123', prNumber: 123 },
      });
      assert.deepEqual(result, { label: null, reason: 'no-handoff' });
    });

    it('derives wm:ready from a tend-claimed handoff at the PR head', () => {
      const result = deriveMergeLabel(baseTask, basePr, {
        ...baseLiveState,
        handoffAtHead: { state: 'tend-claimed', headSha: 'abc123', prNumber: 123 },
      });
      assert.deepEqual(result, { label: 'wm:ready' });
    });
  });

  describe('Rule 8: Fallthrough', () => {
    it('returns null when mergeable but no handoff', () => {
      const liveState: MergeLabelLiveState = {
        ...baseLiveState,
        handoffAtHead: undefined,
      };
      const result = deriveMergeLabel(baseTask, basePr, liveState);
      assert.deepEqual(result, { label: null, reason: 'no-handoff' });
    });
  });

  describe('Acceptance fixtures', () => {
    it('Fixture 1: stale wm:blocked on green PR whose Ready passed → derives wm:ready', () => {
      const pr = { ...basePr, labels: ['wm:blocked'] };
      const result = deriveMergeLabel(baseTask, pr, baseLiveState);
      assert.deepEqual(result, { label: 'wm:ready' });
    });

    it('Fixture 2: wm:ready on PR whose checks went red → derives wm:blocked', () => {
      const pr = { ...basePr, labels: ['wm:ready'] };
      const liveState: MergeLabelLiveState = {
        ...baseLiveState,
        statusCheckRollup: [
          { name: 'ci', conclusion: 'FAILURE', status: 'COMPLETED' },
        ],
      };
      const result = deriveMergeLabel(baseTask, pr, liveState);
      assert.deepEqual(result, { label: 'wm:blocked', reason: 'ci-failing' });
    });

    it('Fixture 3: handoff at old head after update-branch → derives null', () => {
      const task = { ...baseTask, headSha: 'new-sha' };
      const pr = { ...basePr, headSha: 'new-sha' };
      const liveState: MergeLabelLiveState = {
        ...baseLiveState,
        prHeadSha: 'new-sha',
        readyAtHead: {
          verdict: 'ready',
          sha: 'new-sha',
        },
        handoffAtHead: {
          state: 'ready-published',
          headSha: 'old-sha',
          prNumber: 123,
        },
        baseCheck: containsBaseAt('new-sha'),
      };
      const result = deriveMergeLabel(task, pr, liveState);
      assert.deepEqual(result, { label: null, reason: 'no-handoff' });
    });
  });

  describe('Edge cases', () => {
    it('MERGEABLE with pending check → null', () => {
      const liveState: MergeLabelLiveState = {
        ...baseLiveState,
        statusCheckRollup: [
          { name: 'ci', conclusion: '', status: 'QUEUED' },
        ],
      };
      const result = deriveMergeLabel(baseTask, basePr, liveState);
      assert.deepEqual(result, { label: null, reason: 'checks-pending' });
    });

    it('CLEAN with no handoff → null', () => {
      const liveState: MergeLabelLiveState = {
        ...baseLiveState,
        handoffAtHead: undefined,
      };
      const result = deriveMergeLabel(baseTask, basePr, liveState);
      assert.deepEqual(result, { label: null, reason: 'no-handoff' });
    });

    it('CLEAN with handoff at wrong head → null', () => {
      const liveState: MergeLabelLiveState = {
        ...baseLiveState,
        handoffAtHead: {
          state: 'ready-published',
          headSha: 'wrong-head',
          prNumber: 123,
        },
      };
      const result = deriveMergeLabel(baseTask, basePr, liveState);
      assert.deepEqual(result, { label: null, reason: 'no-handoff' });
    });

    it('Transient failure: ready errored reclassifies to ready on next tick', () => {
      // First tick: errored
      const erroredState: MergeLabelLiveState = {
        ...baseLiveState,
        readyAtHead: {
          verdict: 'errored',
          sha: 'abc123',
        },
      };
      const erroredResult = deriveMergeLabel(baseTask, basePr, erroredState);
      assert.deepEqual(erroredResult, { label: 'wm:blocked', reason: 'ready-errored' });

      // Next tick: ready
      const result = deriveMergeLabel(baseTask, basePr, baseLiveState);
      assert.deepEqual(result, { label: 'wm:ready' });
    });

    it('Empty statusCheckRollup is considered all checks completed', () => {
      const liveState: MergeLabelLiveState = {
        ...baseLiveState,
        statusCheckRollup: [],
      };
      const result = deriveMergeLabel(baseTask, basePr, liveState);
      assert.deepEqual(result, { label: 'wm:ready' });
    });
  });
});

describe('reconcileMergeLabelsForPr', () => {
  const baseTask: MergeLabelTaskView = {
    prNumber: 123,
    headSha: 'abc123',
    phase: 'ready',
    featureDir: '/path/to/feature',
  };

  const baseLiveState: MergeLabelLiveState = {
    prHeadSha: 'abc123',
    mergeable: 'MERGEABLE' as const,
    mergeStateStatus: 'CLEAN',
    statusCheckRollup: [
      { name: 'ci', conclusion: 'SUCCESS', status: 'COMPLETED' },
    ],
    readyAtHead: {
      verdict: 'ready' as const,
      sha: 'abc123',
    },
    handoffAtHead: {
      state: 'ready-published' as const,
      headSha: 'abc123',
      prNumber: 123,
    },
    baseCheck: containsBaseAt('abc123'),
  };

  function createMockDeps(overrides?: Partial<ReconcileMergeLabelsDeps>): ReconcileMergeLabelsDeps {
    return {
      readTaskView: async () => baseTask,
      probeLiveState: async () => baseLiveState,
      writeMergeLabel: async () => {},
      logger: {
        info: () => {},
        warn: () => {},
      },
      ...overrides,
    };
  }

  it('returns null decision when task view is not available', async () => {
    const deps = createMockDeps({
      readTaskView: async () => null,
    });
    const pr = { number: 123, labels: [], headSha: 'abc123' };
    const result = await reconcileMergeLabelsForPr(pr, deps);
    assert.deepEqual(result.decision, { label: null, reason: 'no-task-view' });
    assert.deepEqual(result.updatedLabels, []);
    assert.equal(result.noTaskView, true);
  });

  it('no-op when wm:ready label matches derived decision', async () => {
    let setReadyCalled = false;
    const deps = createMockDeps({
      writeMergeLabel: async (_pr, label) => { if (label === 'wm:ready') setReadyCalled = true; },
    });
    const pr = { number: 123, labels: ['wm:ready'], headSha: 'abc123' };
    const result = await reconcileMergeLabelsForPr(pr, deps);
    assert.deepEqual(result.decision, { label: 'wm:ready' });
    assert.deepEqual(result.updatedLabels, ['wm:ready']);
    assert.equal(setReadyCalled, false, 'setReady should not be called');
  });

  it('applies wm:ready when PR has wm:blocked but should be ready', async () => {
    let setReadyCalled = false;
    const deps = createMockDeps({
      writeMergeLabel: async (_pr, label) => { if (label === 'wm:ready') setReadyCalled = true; },
    });
    const pr = { number: 123, labels: ['wm:blocked'], headSha: 'abc123' };
    const result = await reconcileMergeLabelsForPr(pr, deps);
    assert.deepEqual(result.decision, { label: 'wm:ready' });
    assert.deepEqual(result.updatedLabels, ['wm:ready']);
    assert.equal(setReadyCalled, true, 'setReady should be called');
  });

  it('applies wm:blocked when PR has wm:ready but should be blocked', async () => {
    let setBlockedCalled = false;
    let blockedReason = '';
    const deps = createMockDeps({
      probeLiveState: async () => ({
        ...baseLiveState,
        statusCheckRollup: [
          { name: 'ci', conclusion: 'FAILURE', status: 'COMPLETED' },
        ],
      }),
      writeMergeLabel: async (_pr, label, reason) => {
        if (label === 'wm:blocked') {
          setBlockedCalled = true;
          blockedReason = reason ?? '';
        }
      },
    });
    const pr = { number: 123, labels: ['wm:ready'], headSha: 'abc123' };
    const result = await reconcileMergeLabelsForPr(pr, deps);
    assert.deepEqual(result.decision, { label: 'wm:blocked', reason: 'ci-failing' });
    assert.deepEqual(result.updatedLabels, ['wm:blocked']);
    assert.equal(setBlockedCalled, true, 'setBlocked should be called');
    assert.equal(blockedReason, 'ci-failing');
  });

  it('clears labels when derived decision is null', async () => {
    let clearCalled = false;
    const deps = createMockDeps({
      probeLiveState: async () => ({
        ...baseLiveState,
        readyAtHead: undefined,
      }),
      writeMergeLabel: async (_pr, label) => { if (label === null) clearCalled = true; },
    });
    const pr = { number: 123, labels: ['wm:blocked'], headSha: 'abc123' };
    const result = await reconcileMergeLabelsForPr(pr, deps);
    assert.deepEqual(result.decision, { label: null, reason: 'ready-pending' });
    assert.deepEqual(result.updatedLabels, []);
    assert.equal(clearCalled, true, 'clear should be called');
  });

  it('no-op when no labels and derived decision is null', async () => {
    let clearCalled = false;
    const deps = createMockDeps({
      probeLiveState: async () => ({
        ...baseLiveState,
        readyAtHead: undefined,
      }),
      writeMergeLabel: async (_pr, label) => { if (label === null) clearCalled = true; },
    });
    const pr = { number: 123, labels: [], headSha: 'abc123' };
    const result = await reconcileMergeLabelsForPr(pr, deps);
    assert.deepEqual(result.decision, { label: null, reason: 'ready-pending' });
    assert.deepEqual(result.updatedLabels, []);
    assert.equal(clearCalled, false, 'clear should not be called when no labels present');
  });

  it('makes no write for any decision while wm:merging is held (HOK-3449)', async () => {
    const cases: Array<{
      name: string;
      labels: string[];
      live: MergeLabelLiveState;
    }> = [
      {
        name: 'wm:ready decision',
        labels: ['wavemill', 'wm:risk-acknowledged', 'wm:approved', 'wm:merging'],
        live: baseLiveState,
      },
      {
        name: 'wm:blocked decision',
        labels: ['wavemill', 'wm:risk-acknowledged', 'wm:approved', 'wm:ready', 'wm:merging'],
        live: {
          ...baseLiveState,
          statusCheckRollup: [{ name: 'ci', conclusion: 'FAILURE', status: 'COMPLETED' }],
        },
      },
      {
        name: 'null decision',
        labels: ['wavemill', 'wm:risk-acknowledged', 'wm:approved', 'wm:ready', 'wm:merging'],
        live: { ...baseLiveState, readyAtHead: undefined },
      },
    ];

    for (const testCase of cases) {
      const writes: Array<{ label: string | null; reason?: string }> = [];
      const deps = createMockDeps({
        probeLiveState: async () => testCase.live,
        writeMergeLabel: async (_pr, label, reason) => { writes.push({ label, reason }); },
      });
      const pr = { number: 123, labels: testCase.labels, headSha: 'abc123' };
      const result = await reconcileMergeLabelsForPr(pr, deps);
      assert.notEqual(result.decision, null, `${testCase.name}: decision must still be returned`);
      assert.deepEqual(writes, [], `${testCase.name}: a lane-locked PR must get no write`);
      assert.deepEqual(result.updatedLabels, testCase.labels, `${testCase.name}: labels unchanged`);
    }
  });

  it('logs label changes', async () => {
    const logMessages: Array<{ msg: string; meta?: unknown }> = [];
    const deps = createMockDeps({
      writeMergeLabel: async () => {},
      logger: {
        info: (msg, meta) => logMessages.push({ msg, meta }),
        warn: () => {},
      },
    });
    const pr = { number: 123, labels: ['wm:blocked'], headSha: 'abc123' };
    await reconcileMergeLabelsForPr(pr, deps);
    assert.equal(logMessages.length, 1);
    assert.match(logMessages[0].msg, /wm:ready/);
    assert.deepEqual(logMessages[0].meta, {
      pr: 123,
      before: 'wm:blocked',
      after: 'wm:ready',
    });
  });

  it('logs warning and sets noTaskView when task view is not available', async () => {
    const warnings: string[] = [];
    const deps = createMockDeps({
      readTaskView: async () => null,
      logger: {
        info: () => {},
        warn: (msg) => warnings.push(msg),
      },
    });
    const pr = { number: 9999, labels: [], headSha: 'abc123' };
    const result = await reconcileMergeLabelsForPr(pr, deps);
    assert.equal(result.noTaskView, true);
    assert.deepEqual(result.decision, { label: null, reason: 'no-task-view' });
    assert.deepEqual(result.updatedLabels, []);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /\[merge-label\] no task view for #9999/);
  });
});

describe('findTaskInState (real workflow-state shape)', () => {
  it('finds task with pr as string and derives featureDir from worktree + slug', () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'merge-labels-test-'));
    const worktree = tmpDir;
    const slug = 'test-feature';
    const featuresDir = join(worktree, 'features', slug);
    mkdirSync(featuresDir, { recursive: true });
    writeFileSync(join(featuresDir, '.ready-result.json'), JSON.stringify({
      status: 'completed',
      sha: null,
      artifacts: {
        verdict: 'pass',
        readyHeadSha: 'abc123',
      },
    }));

    const state = buildWorkflowState({
      'HOK-9999': { pr: '9999', slug, worktree, phase: 'ready' },
    });

    const result = findTaskInState(9999, state, tmpDir);
    assert.ok(result);
    assert.equal(result.prNumber, 9999);
    assert.equal(result.featureDir, featuresDir);
    assert.equal(result.challengeRole, 'primary');
    assert.equal(result.headSha, 'abc123'); // from ready artifact
  });

  it('identifies challenger role from task ID with _c suffix', () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'merge-labels-test-'));
    const worktree = tmpDir;
    const slug = 'test-feature-c';
    const featuresDir = join(worktree, 'features', slug);
    mkdirSync(featuresDir, { recursive: true });

    const state = buildWorkflowState({
      'HOK-123_c': { pr: '456', slug, worktree, phase: 'ready' },
    });

    const result = findTaskInState(456, state, tmpDir);
    assert.ok(result);
    assert.equal(result.challengeRole, 'challenger');
  });

  it('returns null when pr field is blank', () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'merge-labels-test-'));
    const worktree = tmpDir;
    const slug = 'test-feature';
    const featuresDir = join(worktree, 'features', slug);
    mkdirSync(featuresDir, { recursive: true });

    const state = buildWorkflowState({
      'HOK-789': { pr: '', slug, worktree, phase: 'planning' },
    });

    const result = findTaskInState(789, state, tmpDir);
    assert.equal(result, null);
  });

  it('uses bugs/<slug> when features/<slug> does not exist', () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'merge-labels-test-'));
    const worktree = tmpDir;
    const slug = 'bug-fix';
    const bugsDir = join(worktree, 'bugs', slug);
    mkdirSync(bugsDir, { recursive: true });

    const state = buildWorkflowState({
      'HOK-111': { pr: '111', slug, worktree, phase: 'ready' },
    });

    const result = findTaskInState(111, state, tmpDir);
    assert.ok(result);
    assert.equal(result.featureDir, bugsDir);
  });
});


describe('readMergeLabelEvidence (real Ready artifacts)', () => {
  // Regression: the reconciler called readStageResult('ready', featureDir)
  // with its arguments swapped, so it never saw a Ready result, decided
  // `ready-pending` for every PR, and no PR ever received wm:ready.
  const head = '8c57e6e4a5e18f0aa1b5cf6b59eefa8ed4fb3301';

  function featureDirWithReady(status: 'completed' | 'running', verdict: 'pass' | 'fail'): string {
    const featureDir = mkdtempSync(join(tmpdir(), 'merge-labels-evidence-'));
    writeFileSync(join(featureDir, '.ready-result.json'), JSON.stringify({
      stage: 'ready',
      status,
      startedAt: '2026-10-14T12:36:43.161Z',
      finishedAt: status === 'completed' ? '2026-10-14T13:25:25Z' : null,
      agent: 'claude',
      model: '',
      notes: `verdict: ${verdict}`,
      artifacts: {
        type: 'ready',
        verdict,
        prNumber: 103,
        mergeConflict: 'CLEAN',
        readyHeadSha: head,
      },
    }));
    writeFileSync(join(featureDir, '.ready-tend-handoff.json'), JSON.stringify({
      version: 1,
      prNumber: 103,
      headSha: head,
      token: '4e21bef06990d6943110f972d0b7b8ebf2a8931ef59c5697b5f3cb17d6b025e4',
      state: 'ready-published',
      checkedAt: '2026-10-14T13:04:19.665Z',
      readyPublishedAt: '2026-10-14T13:04:19.838Z',
    }));
    return featureDir;
  }

  it('reads a passed Ready result and the handoff at the head they were written for', async () => {
    const evidence = await readMergeLabelEvidence(featureDirWithReady('completed', 'pass'));
    assert.deepEqual(evidence.readyAtHead, { verdict: 'ready', sha: head });
    assert.deepEqual(evidence.handoffAtHead, { state: 'ready-published', headSha: head, prNumber: 103 });
  });

  it('a green, mergeable PR with that evidence derives wm:ready', async () => {
    const evidence = await readMergeLabelEvidence(featureDirWithReady('completed', 'pass'));
    const decision = deriveMergeLabel(
      { prNumber: 103, headSha: head, phase: 'ready', featureDir: '' },
      { number: 103, labels: ['wavemill'], headSha: head },
      {
        prHeadSha: head,
        mergeable: 'MERGEABLE',
        mergeStateStatus: 'CLEAN',
        statusCheckRollup: [{ name: 'validate', conclusion: 'SUCCESS', status: 'COMPLETED' }],
        baseCheck: containsBaseAt(head),
        ...evidence,
      },
    );
    assert.deepEqual(decision, { label: 'wm:ready' });
  });

  it('maps a failed Ready result to not-ready and a running one to running', async () => {
    assert.equal((await readMergeLabelEvidence(featureDirWithReady('completed', 'pass'))).readyAtHead?.verdict, 'ready');
    assert.equal((await readMergeLabelEvidence(featureDirWithReady('completed', 'fail'))).readyAtHead?.verdict, 'not-ready');
    assert.equal((await readMergeLabelEvidence(featureDirWithReady('running', 'pass'))).readyAtHead?.verdict, 'running');
  });
});

describe('readMergeLabelEvidence (recorded facts, HOK-3316)', () => {
  it('reads the tend-attempt fact and the cross-PR guard verdict from the state dir', async () => {
    const featureDir = mkdtempSync(join(tmpdir(), 'merge-labels-facts-'));
    try {
      writeTendAttemptFact(featureDir, {
        phase: 'rebase',
        prNumber: 1697,
        headSha: 'head-1697',
        baseSha: 'base-1',
        excerpt: 'CONFLICT (content): Merge conflict in shared/validators/wavemill-config.validator.cjs',
        failureClass: 'code-failure',
      });
      writeFileSync(join(featureDir, '.cross-pr-guard-result.json'), JSON.stringify({
        schemaVersion: 1,
        kind: 'cross-pr-guard',
        headSha: 'head-1697',
        writtenAt: '2026-10-22T12:00:00Z',
        detail: { rc: 1, stdout: '{}', stderr: '', baseSha: 'base-1' },
      }));
      const evidence = await readMergeLabelEvidence(featureDir);
      assert.deepEqual(evidence.tendAttempt, { phase: 'rebase', headSha: 'head-1697', baseSha: 'base-1' });
      assert.deepEqual(evidence.crossPrGuard, { status: 'blocked', headSha: 'head-1697' });
    } finally {
      rmSync(featureDir, { recursive: true, force: true });
    }
  });

  it('reads no facts from a state dir without markers', async () => {
    const featureDir = mkdtempSync(join(tmpdir(), 'merge-labels-facts-'));
    try {
      const evidence = await readMergeLabelEvidence(featureDir);
      assert.equal(evidence.tendAttempt, undefined);
      assert.equal(evidence.crossPrGuard, undefined);
    } finally {
      rmSync(featureDir, { recursive: true, force: true });
    }
  });
});

describe('reconcileMergeLabels: aggregate observer finding (HOK-3241)', () => {
  function makeRepo(overlay: Record<string, unknown>): string {
    const dir = mkdtempSync(join(tmpdir(), 'reconcile-merge-labels-'));
    writeFileSync(join(dir, '.wavemill-config.json'), JSON.stringify(overlay), 'utf-8');
    mkdirSync(join(dir, '.wavemill'), { recursive: true });
    // Empty workflow state so no PR matches a task → every PR is a noTaskView.
    writeFileSync(join(dir, '.wavemill', 'workflow-state.json'), JSON.stringify({ tasks: {} }), 'utf-8');
    clearConfigCache(dir);
    return dir;
  }

  it('appends one aggregate finding to observer-findings.jsonl when PRs have no task view', async () => {
    const repo = makeRepo({ integration: { enabled: true, useMillSession: true }, observer: { enabled: true } });
    try {
      const prs = [
        { number: 101, labels: [] as string[], headSha: 'h1' },
        { number: 202, labels: [] as string[], headSha: 'h2' },
      ];
      await reconcileMergeLabels(prs, repo);
      const findingsPath = join(repo, '.wavemill', 'observer-findings.jsonl');
      assert.ok(existsSync(findingsPath), 'expected observer-findings.jsonl to be created');
      const lines = readFileSync(findingsPath, 'utf-8').trim().split('\n').filter(Boolean);
      assert.equal(lines.length, 1);
      const parsed = JSON.parse(lines[0]);
      assert.equal(parsed.subsystem, 'merge-label-reconciler');
      assert.match(parsed.title, /no task view for 2 PR/);
      assert.equal(parsed.severity, 'medium');
      assert.deepEqual(parsed.context.prNumbers, [101, 202]);
      assert.equal(parsed.context.prCount, 2);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('observer-disabled: no finding is appended even when PRs lack task view', async () => {
    const repo = makeRepo({ integration: { enabled: false }, observer: { enabled: false } });
    try {
      const prs = [{ number: 303, labels: [] as string[], headSha: 'h3' }];
      await reconcileMergeLabels(prs, repo);
      assert.equal(existsSync(join(repo, '.wavemill', 'observer-findings.jsonl')), false);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});

// HOK-3242: every null decision path emits a log line with its reason.
describe('reconcileMergeLabelsForPr: every null decision is logged with a reason', () => {
  const baseTask: MergeLabelTaskView = {
    prNumber: 123,
    headSha: 'abc123',
    phase: 'ready',
    featureDir: '/path/to/feature',
  };

  const greenLive: MergeLabelLiveState = {
    prHeadSha: 'abc123',
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
    statusCheckRollup: [{ name: 'ci', conclusion: 'SUCCESS', status: 'COMPLETED' }],
    readyAtHead: { verdict: 'ready', sha: 'abc123' },
    handoffAtHead: { state: 'ready-published', headSha: 'abc123', prNumber: 123 },
    baseCheck: containsBaseAt('abc123'),
  };

  function depsWithLive(liveState: MergeLabelLiveState): {
    deps: ReconcileMergeLabelsDeps;
    infos: Array<{ msg: string; meta?: unknown }>;
  } {
    const infos: Array<{ msg: string; meta?: unknown }> = [];
    const deps: ReconcileMergeLabelsDeps = {
      readTaskView: async () => baseTask,
      probeLiveState: async () => liveState,
      writeMergeLabel: async () => {},
      logger: {
        info: (msg, meta) => infos.push({ msg, meta }),
        warn: () => {},
      },
    };
    return { deps, infos };
  }

  const cases: Array<{ name: string; reason: string; live: MergeLabelLiveState }> = [
    {
      name: 'head-mismatch',
      reason: 'head-mismatch',
      live: { ...greenLive, prHeadSha: 'different' },
    },
    {
      name: 'ready-evidence-stale',
      reason: 'ready-evidence-stale',
      live: { ...greenLive, readyAtHead: { verdict: 'ready', sha: 'other' } },
    },
    {
      name: 'ready-pending (missing readyAtHead)',
      reason: 'ready-pending',
      live: { ...greenLive, readyAtHead: undefined },
    },
    {
      name: 'ready-pending (running)',
      reason: 'ready-pending',
      live: { ...greenLive, readyAtHead: { verdict: 'running', sha: 'abc123' } },
    },
    {
      name: 'ready-unknown (defensive branch via cast verdict)',
      reason: 'ready-unknown',
      live: {
        ...greenLive,
        readyAtHead: { verdict: 'bogus' as unknown as 'ready', sha: 'abc123' },
      },
    },
    {
      name: 'checks-pending',
      reason: 'checks-pending',
      live: {
        ...greenLive,
        statusCheckRollup: [{ name: 'ci', conclusion: '', status: 'IN_PROGRESS' }],
      },
    },
    {
      name: 'no-handoff',
      reason: 'no-handoff',
      live: { ...greenLive, handoffAtHead: undefined },
    },
  ];

  for (const c of cases) {
    it(`logs reason=${c.reason} when live state hits ${c.name}`, async () => {
      const { deps, infos } = depsWithLive(c.live);
      const pr = { number: 123, labels: [] as string[], headSha: 'abc123' };
      const result = await reconcileMergeLabelsForPr(pr, deps);
      assert.equal(result.decision?.label, null);
      assert.equal((result.decision as { reason?: string }).reason, c.reason);
      const match = infos.find((entry) => /Merge label unchanged/.test(entry.msg));
      assert.ok(match, `expected a Merge label unchanged info log; got: ${JSON.stringify(infos)}`);
      assert.equal((match.meta as { reason?: string }).reason, c.reason);
      assert.equal((match.meta as { pr?: number }).pr, 123);
    });
  }
});

// HOK-3242: reconcileMergeLabels returns a ReconcileReport with per-PR decisions.
describe('reconcileMergeLabels: ReconcileReport round-trip', () => {
  it('populates decisionByPr for every PR seen', async () => {
    const prs = [
      { number: 1, labels: [] as string[], headSha: 'sha-1' },
      { number: 2, labels: [] as string[], headSha: 'sha-2' },
      { number: 3, labels: [] as string[], headSha: 'sha-3' },
    ];
    // Point repoDir at an empty tmp dir so readWorkflowState returns null;
    // the reconciler then produces `no-task-view` for each PR.
    const tmpRepo = mkdtempSync(join(tmpdir(), 'reconcile-report-'));
    mkdirSync(join(tmpRepo, '.wavemill'), { recursive: true });
    writeFileSync(join(tmpRepo, '.wavemill', 'workflow-state.json'), JSON.stringify(buildWorkflowState({})));
    const report = await reconcileMergeLabels(prs, tmpRepo);
    assert.equal(report.decisionByPr.size, 3);
    for (const pr of prs) {
      const decision = report.decisionByPr.get(pr.number);
      assert.ok(decision, `expected a decision for PR #${pr.number}`);
      assert.deepEqual(decision, { label: null, reason: 'no-task-view' });
    }
    assert.deepEqual(report.noTaskViewPrs, [1, 2, 3]);
  });
});

describe('one handoff gate: real handoff records (HOK-3450)', () => {
  const head = '8c57e6e4a5e18f0aa1b5cf6b59eefa8ed4fb3301';
  const prNumber = 3450;

  function featureDirWithPassedReady(): string {
    const featureDir = mkdtempSync(join(tmpdir(), 'merge-labels-handoff-gate-'));
    writeFileSync(join(featureDir, '.ready-result.json'), JSON.stringify({
      stage: 'ready',
      status: 'completed',
      startedAt: '2026-11-09T12:36:43.161Z',
      finishedAt: '2026-11-09T13:25:25Z',
      agent: 'claude',
      model: '',
      notes: 'verdict: pass',
      artifacts: { type: 'ready', verdict: 'pass', prNumber, mergeConflict: 'CLEAN', readyHeadSha: head },
    }));
    return featureDir;
  }

  const task = (featureDir: string): MergeLabelTaskView => ({ prNumber, headSha: head, phase: 'ready', featureDir });

  async function liveState(featureDir: string): Promise<MergeLabelLiveState> {
    return {
      prHeadSha: head,
      mergeable: 'MERGEABLE',
      mergeStateStatus: 'CLEAN',
      statusCheckRollup: [{ name: 'ci', conclusion: 'SUCCESS', status: 'COMPLETED' }],
      baseCheck: containsBaseAt(head),
      ...(await readMergeLabelEvidence(featureDir)),
    };
  }

  it('checked earns no label; ready-published and tend-claimed earn wm:ready', async () => {
    const featureDir = featureDirWithPassedReady();
    try {
      const pr = { number: prNumber, labels: [], headSha: head };

      await recordReadyChecked(featureDir, prNumber, head);
      assert.deepEqual(
        deriveMergeLabel(task(featureDir), pr, await liveState(featureDir)),
        { label: null, reason: 'no-handoff' },
      );

      await publishReadyHandoff(featureDir, prNumber, head);
      assert.deepEqual(deriveMergeLabel(task(featureDir), pr, await liveState(featureDir)), { label: 'wm:ready' });

      assert.equal((await claimReadyHandoff(featureDir, prNumber, head)).outcome, 'claimed');
      assert.deepEqual(deriveMergeLabel(task(featureDir), pr, await liveState(featureDir)), { label: 'wm:ready' });
    } finally {
      rmSync(featureDir, { recursive: true, force: true });
    }
  });

  it('a refused publish flips no label across reconcile passes, then one publish labels once', async () => {
    const featureDir = featureDirWithPassedReady();
    try {
      // Ready recorded its evidence, then the publish was refused: the record
      // stays `checked` at the PR head.
      await recordReadyChecked(featureDir, prNumber, head);

      let labels: string[] = [];
      const writes: Array<string | null> = [];
      const deps: ReconcileMergeLabelsDeps = {
        readTaskView: async () => task(featureDir),
        probeLiveState: async () => liveState(featureDir),
        writeMergeLabel: async (_pr, label) => {
          writes.push(label);
          labels = label ? [label] : [];
        },
        logger: { info: () => {}, warn: () => {} },
      };
      // One tend poll: reconcile the label, then try to take the PR the way
      // tend does. A refused claim strips wm:ready.
      const poll = async () => {
        await reconcileMergeLabelsForPr({ number: prNumber, labels, headSha: head }, deps);
        if (!labels.includes('wm:ready')) return 'not-offered';
        const claim = await claimReadyHandoff(featureDir, prNumber, head);
        if (claim.outcome === 'rejected') labels = [];
        return claim.outcome;
      };

      for (let pass = 0; pass < 5; pass += 1) {
        assert.equal(await poll(), 'not-offered', `pass ${pass}: tend must not be offered a checked handoff`);
      }
      assert.deepEqual(writes, [], 'no label write while the publish is refused');

      // The retry publishes; the label is written once and the claim holds.
      await publishReadyHandoff(featureDir, prNumber, head);
      assert.equal(await poll(), 'claimed');
      assert.equal(await poll(), 'already-claimed');
      assert.deepEqual(writes, ['wm:ready']);
    } finally {
      rmSync(featureDir, { recursive: true, force: true });
    }
  });
});
