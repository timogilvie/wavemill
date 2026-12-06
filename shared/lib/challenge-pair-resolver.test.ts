import historicalEvalFailure from '../../tests/fixtures/incidents/hok-3076-eval-failure.json' with {type:'json'};
import {buildWorkflowState} from '../../tests/lib/task-builder.ts';
import {classifyFailure} from './failure-policy.ts';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { readChallengeComparisons } from './challenge-comparison.ts';
import { resolvePrimaryMergedPair, resolveUnresolvablePair } from './challenge-pair-resolver.ts';
import { applyChallengePairGates, type ChallengeEligibleWorkItem } from './tend-challenge-gate.ts';

function setupRepoDir(config: Record<string, unknown> = {}): { repoDir: string; cleanup: () => void } {
  const repoDir = mkdtempSync(join(tmpdir(), 'wavemill-resolver-'));
  mkdirSync(join(repoDir, '.wavemill', 'evals'), { recursive: true });
  writeFileSync(
    join(repoDir, '.wavemill-config.json'),
    JSON.stringify({
      integration: { integrationBranch: 'auto/integration' },
      ...config,
    }),
  );
  return {
    repoDir,
    cleanup: () => rmSync(repoDir, { recursive: true, force: true }),
  };
}

function writeWorkflowState(
  repoDir: string,
  tasks: Record<string, unknown>,
  jobs: Record<string, unknown> = {},
): void {
  mkdirSync(join(repoDir, '.wavemill'), { recursive: true });
  writeFileSync(join(repoDir, '.wavemill', 'workflow-state.json'), JSON.stringify({ tasks, jobs }));
}

function makeWorkItem(number: number, headRefName: string, challengePairId: string): ChallengeEligibleWorkItem {
  return {
    pr: {
      number,
      title: `PR ${number}`,
      headRefName,
      createdAt: '2026-07-01T00:00:00Z',
      labels: [],
    },
    metadata: {
      challenge: true,
      challengePairId,
    },
  };
}

test('resolver is idempotent for orphaned pairs', async () => {
  const { repoDir, cleanup } = setupRepoDir();
  try {
    writeWorkflowState(repoDir, {
      HOK_1: {
        pr: 101,
        branch: 'task/orphaned',
        updated: '2026-07-01T00:00:00Z',
        challengePairId: 'pair-1',
        challengeRole: 'primary',
        challengeModel: 'gpt-5.5',
        evalCompleted: true,
      },
    });

    const now = () => new Date('2026-07-17T12:00:00Z');
    const first = await resolveUnresolvablePair({ pairId: 'pair-1', repoDir, now });
    const second = await resolveUnresolvablePair({ pairId: 'pair-1', repoDir, now });

    assert.equal(first.status, 'resolved');
    assert.equal(second.status, 'already-resolved');
    assert.equal(readChallengeComparisons(join(repoDir, '.wavemill', 'evals')).length, 1);
  } finally {
    cleanup();
  }
});

test('primary-merged resolver writes forfeit and supersedes challenger', async () => {
  const { repoDir, cleanup } = setupRepoDir();
  try {
    writeWorkflowState(repoDir, {
      HOK_1: {
        pr: 1230,
        branch: 'task/primary',
        updated: '2026-08-24T16:56:00Z',
        challengePairId: 'pair-primary-merged',
        challengeRole: 'primary',
        challengeModel: 'gpt-5',
        evalCompleted: true,
      },
      HOK_1_c: {
        branch: 'task/primary-challenger',
        updated: '2026-08-24T16:57:00Z',
        challengePairId: 'pair-primary-merged',
        challengeRole: 'challenger',
        challengeModel: 'claude-sonnet-4',
        phase: 'review',
        status: 'active',
      },
    });

    const result = await resolvePrimaryMergedPair({
      pairId: 'pair-primary-merged',
      primaryPr: 1230,
      repoDir,
      now: () => new Date('2026-08-24T17:02:49Z'),
    });

    assert.equal(result.status, 'resolved');
    assert.equal(result.outcome, 'forfeit');
    assert.equal(result.reason, 'primary_merged');
    assert.equal(result.record.winner, 'primary');
    assert.equal(result.record.terminalReason, 'primary_merged');
    assert.equal(result.record.noComparisonReason, 'primary_merged');
    assert.match(result.record.rationale, /Primary PR #1230 merged/);
    assert.equal(readChallengeComparisons(join(repoDir, '.wavemill', 'evals')).length, 1);

    const state = JSON.parse(readFileSync(join(repoDir, '.wavemill', 'workflow-state.json'), 'utf-8'));
    assert.equal(state.tasks.HOK_1_c.phase, 'superseded');
    assert.equal(state.tasks.HOK_1_c.status, 'superseded');
    assert.equal(state.tasks.HOK_1_c.supersededReason, 'Primary already merged as PR #1230');
    assert.equal(state.tasks.HOK_1_c.supersededAt, '2026-08-24T17:02:49.000Z');
    assert.equal(state.tasks.HOK_1_c.challengeAborted, 'Primary already merged as PR #1230');
  } finally {
    cleanup();
  }
});

test('primary-merged resolver is idempotent when challenger is already superseded', async () => {
  const { repoDir, cleanup } = setupRepoDir();
  try {
    writeWorkflowState(repoDir, {
      HOK_1: {
        pr: 1227,
        branch: 'task/primary',
        challengePairId: 'pair-idempotent',
        challengeRole: 'primary',
        challengeModel: 'gpt-5',
        evalCompleted: true,
      },
      HOK_1_c: {
        branch: 'task/primary-challenger',
        challengePairId: 'pair-idempotent',
        challengeRole: 'challenger',
        challengeModel: 'claude-sonnet-4',
        phase: 'superseded',
        status: 'superseded',
        supersededReason: 'Primary already merged as PR #1227',
        supersededAt: '2026-08-24T15:25:37.000Z',
        challengeAborted: 'Primary already merged as PR #1227',
      },
    });

    const first = await resolvePrimaryMergedPair({
      pairId: 'pair-idempotent',
      primaryPr: 1227,
      repoDir,
      now: () => new Date('2026-08-24T15:25:37Z'),
    });
    const second = await resolvePrimaryMergedPair({
      pairId: 'pair-idempotent',
      primaryPr: 1227,
      repoDir,
      now: () => new Date('2026-08-24T16:00:00Z'),
    });

    assert.equal(first.status, 'resolved');
    assert.equal(second.status, 'already-resolved');
    assert.equal(readChallengeComparisons(join(repoDir, '.wavemill', 'evals')).length, 1);
    const state = JSON.parse(readFileSync(join(repoDir, '.wavemill', 'workflow-state.json'), 'utf-8'));
    assert.equal(state.tasks.HOK_1_c.supersededAt, '2026-08-24T15:25:37.000Z');
  } finally {
    cleanup();
  }
});

test('primary-merged resolver writes forfeit when challenger is absent', async () => {
  const { repoDir, cleanup } = setupRepoDir();
  try {
    writeWorkflowState(repoDir, {
      HOK_1: {
        pr: 1230,
        branch: 'task/primary',
        challengePairId: 'pair-no-challenger',
        challengeRole: 'primary',
        challengeModel: 'gpt-5',
        evalCompleted: true,
      },
    });

    const result = await resolvePrimaryMergedPair({
      pairId: 'pair-no-challenger',
      primaryPr: 1230,
      repoDir,
      now: () => new Date('2026-08-24T17:02:49Z'),
    });

    assert.equal(result.status, 'resolved');
    assert.equal(result.record.winner, 'primary');
    assert.equal(result.record.challengerModel, 'unknown');
    assert.equal(readChallengeComparisons(join(repoDir, '.wavemill', 'evals')).length, 1);
  } finally {
    cleanup();
  }
});

test('primary-merged resolver dry run does not append or mutate state', async () => {
  const { repoDir, cleanup } = setupRepoDir();
  try {
    writeWorkflowState(repoDir, {
      HOK_1: {
        pr: 1230,
        branch: 'task/primary',
        challengePairId: 'pair-dry-run',
        challengeRole: 'primary',
        challengeModel: 'gpt-5',
        evalCompleted: true,
      },
      HOK_1_c: {
        branch: 'task/primary-challenger',
        challengePairId: 'pair-dry-run',
        challengeRole: 'challenger',
        challengeModel: 'claude-sonnet-4',
        phase: 'review',
        status: 'active',
      },
    });

    const result = await resolvePrimaryMergedPair({
      pairId: 'pair-dry-run',
      primaryPr: 1230,
      repoDir,
      dryRun: true,
      now: () => new Date('2026-08-24T17:02:49Z'),
    });

    assert.equal(result.status, 'resolved');
    assert.equal(result.dryRun, true);
    assert.equal(readChallengeComparisons(join(repoDir, '.wavemill', 'evals')).length, 0);
    const state = JSON.parse(readFileSync(join(repoDir, '.wavemill', 'workflow-state.json'), 'utf-8'));
    assert.equal(state.tasks.HOK_1_c.phase, 'review');
    assert.equal(state.tasks.HOK_1_c.status, 'active');
    assert.equal(state.tasks.HOK_1_c.abortedReason, undefined);
  } finally {
    cleanup();
  }
});

test('primary-merged resolver supersedes active challenger when record already exists', async () => {
  const { repoDir, cleanup } = setupRepoDir();
  try {
    writeWorkflowState(repoDir, {
      HOK_1: {
        pr: 1230,
        branch: 'task/primary',
        challengePairId: 'pair-existing-record',
        challengeRole: 'primary',
        challengeModel: 'gpt-5',
        evalCompleted: true,
      },
      HOK_1_c: {
        branch: 'task/primary-challenger',
        challengePairId: 'pair-existing-record',
        challengeRole: 'challenger',
        challengeModel: 'claude-sonnet-4',
        phase: 'review',
        status: 'active',
      },
    });

    const first = await resolvePrimaryMergedPair({
      pairId: 'pair-existing-record',
      primaryPr: 1230,
      repoDir,
      dryRun: true,
      now: () => new Date('2026-08-24T17:02:49Z'),
    });
    assert.equal(first.status, 'resolved');
    writeFileSync(
      join(repoDir, '.wavemill', 'evals', 'challenge-records.jsonl'),
      `${JSON.stringify(first.record)}\n`,
    );

    const second = await resolvePrimaryMergedPair({
      pairId: 'pair-existing-record',
      primaryPr: 1230,
      repoDir,
      now: () => new Date('2026-08-24T17:03:00Z'),
    });

    assert.equal(second.status, 'already-resolved');
    const state = JSON.parse(readFileSync(join(repoDir, '.wavemill', 'workflow-state.json'), 'utf-8'));
    assert.equal(state.tasks.HOK_1_c.phase, 'superseded');
    assert.equal(state.tasks.HOK_1_c.status, 'superseded');
    assert.equal(state.tasks.HOK_1_c.supersededReason, 'Primary already merged as PR #1230');
    assert.equal(state.tasks.HOK_1_c.challengeAborted, 'Primary already merged as PR #1230');
  } finally {
    cleanup();
  }
});

test('resolver writes a forfeit for an orphaned pair with a completed survivor', async () => {
  const { repoDir, cleanup } = setupRepoDir();
  try {
    writeWorkflowState(repoDir, {
      HOK_1: {
        pr: 101,
        branch: 'task/orphaned',
        updated: '2026-07-01T00:00:00Z',
        challengePairId: 'pair-1',
        challengeRole: 'primary',
        challengeModel: 'gpt-5.5',
        evalCompleted: true,
      },
    });

    const result = await resolveUnresolvablePair({
      pairId: 'pair-1',
      repoDir,
      reason: 'orphan-sibling',
      now: () => new Date('2026-07-17T12:00:00Z'),
    });

    assert.equal(result.status, 'resolved');
    assert.equal(result.outcome, 'forfeit');
    assert.equal(result.record.winner, 'primary');
    assert.equal(result.record.terminalReason, 'orphan_pair');
    assert.equal(result.record.noComparisonReason, 'challenger_never_launched');
  } finally {
    cleanup();
  }
});

test('resolver marks lone primary with launched challenger marker as orphan_pair', async () => {
  const { repoDir, cleanup } = setupRepoDir();
  try {
    writeWorkflowState(repoDir, {
      HOK_1: {
        pr: 101,
        branch: 'task/orphaned',
        updated: '2026-07-01T00:00:00Z',
        challengePairId: 'pair-1',
        challengeRole: 'primary',
        challengeModel: 'gpt-5.5',
        evalCompleted: true,
        challengerLaunched: true,
      },
    });

    const result = await resolveUnresolvablePair({
      pairId: 'pair-1',
      repoDir,
      reason: 'orphan-sibling',
      now: () => new Date('2026-07-17T12:00:00Z'),
    });

    assert.equal(result.status, 'resolved');
    assert.equal(result.outcome, 'forfeit');
    assert.equal(result.record.winner, 'primary');
    assert.equal(result.record.terminalReason, 'orphan_pair');
    assert.equal(result.record.noComparisonReason, 'orphan_pair');
  } finally {
    cleanup();
  }
});

test('resolver repairs a blank primary role instead of writing an orphan forfeit', async () => {
  const { repoDir, cleanup } = setupRepoDir();
  try {
    writeWorkflowState(repoDir, {
      'HOK-2870': {
        pr: 1226,
        branch: 'task/eight-test-files',
        updated: '2026-07-01T00:00:00Z',
        challengePairId: 'HOK-2870',
        challengeRole: '',
        challengeModel: 'gpt-5',
        evalCompleted: true,
      },
      'HOK-2870_c': {
        pr: 1225,
        branch: 'task/eight-test-files-challenger',
        updated: '2026-07-01T00:00:00Z',
        challengePairId: 'HOK-2870',
        challengeRole: 'challenger',
        challengeModel: 'claude-sonnet-4',
        evalCompleted: true,
      },
    });

    const result = await resolveUnresolvablePair({
      pairId: 'HOK-2870',
      repoDir,
      reason: 'orphan-sibling',
      now: () => new Date('2026-07-17T12:00:00Z'),
    });

    assert.equal(result.status, 'skipped');
    assert.match(result.reason, /manual repair|not currently unresolvable|requires manual repair/);
    assert.equal(readChallengeComparisons(join(repoDir, '.wavemill', 'evals')).length, 0);
    const state = JSON.parse(readFileSync(join(repoDir, '.wavemill', 'workflow-state.json'), 'utf-8'));
    assert.equal(state.tasks['HOK-2870'].challengeRole, 'primary');
  } finally {
    cleanup();
  }
});

test('resolver suppresses a non-decisive orphan record when no side completed eval', async () => {
  const { repoDir, cleanup } = setupRepoDir();
  try {
    writeWorkflowState(repoDir, {
      HOK_1: {
        pr: 101,
        branch: 'task/orphaned',
        updated: '2026-07-01T00:00:00Z',
        challengePairId: 'pair-1',
        challengeRole: 'primary',
        challengeModel: 'gpt-5.5',
      },
    });

    const result = await resolveUnresolvablePair({
      pairId: 'pair-1',
      repoDir,
      reason: 'orphan-sibling',
      now: () => new Date('2026-07-17T12:00:00Z'),
    });

    assert.equal(result.status, 'skipped');
    assert.match(result.reason, /non-decisive stall record suppressed/);
    assert.equal(readChallengeComparisons(join(repoDir, '.wavemill', 'evals')).length, 0);
  } finally {
    cleanup();
  }
});

test('resolver skips an eval-exhausted sibling instead of forfeiting', async () => {
  const { repoDir, cleanup } = setupRepoDir();
  try {
    writeWorkflowState(repoDir, {
      HOK_1: {
        pr: 101,
        branch: 'task/primary',
        updated: '2026-07-01T00:00:00Z',
        challengePairId: 'pair-1',
        challengeRole: 'primary',
        challengeModel: 'gpt-5.5',
        evalCompleted: true,
      },
      HOK_1_c: {
        pr: 102,
        branch: 'task/primary-challenger',
        updated: '2026-07-01T00:00:00Z',
        challengePairId: 'pair-1',
        challengeRole: 'challenger',
        challengeModel: 'claude-opus-4-8',
        evalFailed: true,
        evalHardFailureRetryCount: 2,
      },
    });

    const result = await resolveUnresolvablePair({
      pairId: 'pair-1',
      repoDir,
      reason: 'sibling-eval-hard-failed',
      now: () => new Date('2026-07-17T12:00:00Z'),
    });

    // HOK-3255: eval-hard-failed exhaustion is unattributed infrastructure —
    // it can never establish that a model lost, so the resolver skips and
    // writes no comparison record.
    assert.equal(result.status, 'skipped');
    assert.match(result.reason, /unattributed infrastructure/);
    assert.equal(readChallengeComparisons(join(repoDir, '.wavemill', 'evals')).length, 0);
  } finally {
    cleanup();
  }
});

test('resolver skips an eval-exhausted pair (both sides) instead of double-forfeiting', async () => {
  const { repoDir, cleanup } = setupRepoDir();
  try {
    writeWorkflowState(repoDir, {
      HOK_1: {
        pr: 101,
        branch: 'task/primary',
        updated: '2026-07-01T00:00:00Z',
        challengePairId: 'pair-1',
        challengeRole: 'primary',
        challengeModel: 'gpt-5.5',
        evalFailed: true,
        evalHardFailureRetryCount: 2,
      },
      HOK_1_c: {
        pr: 102,
        branch: 'task/primary-challenger',
        updated: '2026-07-01T00:00:00Z',
        challengePairId: 'pair-1',
        challengeRole: 'challenger',
        challengeModel: 'claude-opus-4-8',
        evalFailed: true,
        evalHardFailureRetryCount: 2,
      },
    });

    const result = await resolveUnresolvablePair({
      pairId: 'pair-1',
      repoDir,
      reason: 'both-eval-hard-failed',
      now: () => new Date('2026-07-17T12:00:00Z'),
    });

    // HOK-3255: retry exhaustion is unattributed infrastructure — no winner,
    // no comparison record, both sides stay blocked until an eval re-runs.
    assert.equal(result.status, 'skipped');
    assert.match(result.reason, /unattributed infrastructure/);
    assert.equal(readChallengeComparisons(join(repoDir, '.wavemill', 'evals')).length, 0);
  } finally {
    cleanup();
  }
});

test('resolver waits for hard-failure config before resolving exhausted retries', async () => {
  const { repoDir, cleanup } = setupRepoDir({
    challenge: { eval: { hardFailureRetryMaxAttempts: 3 } },
  });
  try {
    writeWorkflowState(repoDir, {
      HOK_1: {
        pr: 101,
        branch: 'task/primary',
        updated: '2026-07-01T00:00:00Z',
        challengePairId: 'pair-1',
        challengeRole: 'primary',
        challengeModel: 'gpt-5.5',
        evalCompleted: true,
      },
      HOK_1_c: {
        pr: 102,
        branch: 'task/primary-challenger',
        updated: '2026-07-01T00:00:00Z',
        challengePairId: 'pair-1',
        challengeRole: 'challenger',
        challengeModel: 'claude-opus-4-8',
        evalFailed: true,
        evalHardFailureRetryCount: 2,
      },
    });

    const result = await resolveUnresolvablePair({
      pairId: 'pair-1',
      repoDir,
      remoteBranches: ['task/primary', 'task/primary-challenger'],
      now: () => new Date('2026-07-17T12:00:00Z'),
    });

    assert.equal(result.status, 'skipped');
    assert.match(result.reason, /not currently unresolvable/);
  } finally {
    cleanup();
  }
});

test('resolver skips an eval-exhausted sibling regardless of soft retry config', async () => {
  const { repoDir, cleanup } = setupRepoDir({
    challenge: { eval: { retryMaxAttempts: 3 } },
  });
  try {
    writeWorkflowState(repoDir, {
      HOK_1: {
        pr: 101,
        branch: 'task/primary',
        updated: '2026-07-01T00:00:00Z',
        challengePairId: 'pair-1',
        challengeRole: 'primary',
        challengeModel: 'gpt-5.5',
        evalCompleted: true,
      },
      HOK_1_c: {
        pr: 102,
        branch: 'task/primary-challenger',
        updated: '2026-07-01T00:00:00Z',
        challengePairId: 'pair-1',
        challengeRole: 'challenger',
        challengeModel: 'claude-opus-4-8',
        evalFailed: true,
        evalHardFailureRetryCount: 2,
      },
    });

    const result = await resolveUnresolvablePair({
      pairId: 'pair-1',
      repoDir,
      remoteBranches: ['task/primary', 'task/primary-challenger'],
      now: () => new Date('2026-07-17T12:00:00Z'),
    });

    // HOK-3255: retry exhaustion is unattributed infrastructure regardless of
    // which retry ceiling applies; the resolver never forfeits from it.
    assert.equal(result.status, 'skipped');
    assert.match(result.reason, /unattributed infrastructure/);
    assert.equal(readChallengeComparisons(join(repoDir, '.wavemill', 'evals')).length, 0);
  } finally {
    cleanup();
  }
});

test('resolver skips an eval-exhausted sibling regardless of hard-failure retry config', async () => {
  const { repoDir, cleanup } = setupRepoDir({
    challenge: { eval: { hardFailureRetryMaxAttempts: 5 } },
  });
  const previous = process.env.WAVEMILL_EVAL_HARD_FAILURE_MAX_RETRIES;
  try {
    process.env.WAVEMILL_EVAL_HARD_FAILURE_MAX_RETRIES = '2';
    writeWorkflowState(repoDir, {
      HOK_1: {
        pr: 101,
        branch: 'task/primary',
        updated: '2026-07-01T00:00:00Z',
        challengePairId: 'pair-1',
        challengeRole: 'primary',
        challengeModel: 'gpt-5.5',
        evalCompleted: true,
      },
      HOK_1_c: {
        pr: 102,
        branch: 'task/primary-challenger',
        updated: '2026-07-01T00:00:00Z',
        challengePairId: 'pair-1',
        challengeRole: 'challenger',
        challengeModel: 'claude-opus-4-8',
        evalFailed: true,
        evalHardFailureRetryCount: 2,
      },
    });

    const result = await resolveUnresolvablePair({
      pairId: 'pair-1',
      repoDir,
      remoteBranches: ['task/primary', 'task/primary-challenger'],
      now: () => new Date('2026-07-17T12:00:00Z'),
    });

    // The env var still decides whether the pair is *detected* as escalated
    // (the gate needs that), but the resolver never resolves a forfeit from it.
    assert.equal(result.status, 'skipped');
    assert.match(result.reason, /unattributed infrastructure/);
    assert.equal(readChallengeComparisons(join(repoDir, '.wavemill', 'evals')).length, 0);
  } finally {
    if (previous === undefined) {
      delete process.env.WAVEMILL_EVAL_HARD_FAILURE_MAX_RETRIES;
    } else {
      process.env.WAVEMILL_EVAL_HARD_FAILURE_MAX_RETRIES = previous;
    }
    cleanup();
  }
});

test('resolver unblocks the surviving PR in applyChallengePairGates', async () => {
  const { repoDir, cleanup } = setupRepoDir({ challenge: { autoMergeWinner: true } });
  try {
    writeWorkflowState(repoDir, {
      HOK_1: {
        pr: 101,
        branch: 'task/orphaned',
        updated: '2026-07-01T00:00:00Z',
        challengePairId: 'pair-1',
        challengeRole: 'primary',
        challengeModel: 'gpt-5.5',
        evalCompleted: true,
      },
    });

    const resolution = await resolveUnresolvablePair({
      pairId: 'pair-1',
      repoDir,
      reason: 'orphan-sibling',
      now: () => new Date('2026-07-17T12:00:00Z'),
    });
    assert.equal(resolution.status, 'resolved');

    const result = await applyChallengePairGates(
      [makeWorkItem(101, 'task/orphaned', 'pair-1')],
      [],
      repoDir,
      {
        remoteBranches: ['task/orphaned'],
        coolOffSeconds: 0,
      },
    );

    assert.equal(result.eligible.length, 1);
    assert.equal(result.eligible[0].pr.number, 101);
    assert.equal(result.blocked.length, 0);
  } finally {
    cleanup();
  }
});

test('resolver auto-detects both aborted arms and forfeits to completed survivor', async () => {
  const { repoDir, cleanup } = setupRepoDir();
  try {
    writeWorkflowState(repoDir, {
      HOK_1: {
        pr: 101,
        branch: 'task/primary',
        updated: '2026-07-01T00:00:00Z',
        challengePairId: 'pair-abort',
        challengeRole: 'primary',
        challengeModel: 'gpt-5.5',
        evalCompleted: true,
        challengeAborted: 'terminal_stage_failure:tool-use-unsupported',
        challengeAbortedDetail: '404 No endpoints found that support tool use',
        challengeAbortedStage: 'coding',
      },
      HOK_1_c: {
        branch: 'task/primary-challenger',
        updated: '2026-07-01T00:00:00Z',
        challengePairId: 'pair-abort',
        challengeRole: 'challenger',
        challengeModel: 'qwen-2.5-coder-32b',
        challengeAborted: 'terminal_stage_failure:tool-use-unsupported',
        challengeAbortedDetail: '404 No endpoints found that support tool use.',
        challengeAbortedStage: 'coding',
      },
    });

    const result = await resolveUnresolvablePair({ pairId: 'pair-abort', repoDir });

    assert.equal(result.status, 'resolved');
    assert.equal(result.reason, 'both-challenge-aborted');
    assert.equal(result.outcome, 'forfeit');
    assert.equal(result.record.winner, 'primary');
    assert.equal(result.record.terminalReason, 'challenger_challenge_aborted');
    assert.equal(result.record.primaryEvalScore, null);
    assert.equal(result.record.challengerEvalScore, null);
    assert.equal(result.record.primaryCompleted, true);
    assert.equal(result.record.challengerCompleted, false);
    assert.equal(result.record.armFailures?.[1].model, 'qwen-2.5-coder-32b');
    assert.equal(result.record.armFailures?.[1].failureKind, 'tool-use-unsupported');
    assert.equal(result.record.armFailures?.[1].faultClass, 'selection-fault');
    assert.match(result.record.rationale, /qwen-2\.5-coder-32b/);
    assert.match(result.record.rationale, /tool-use-unsupported/);
    assert.doesNotMatch(result.record.rationale, /orphaned/);
  } finally {
    cleanup();
  }
});

test('resolver resolves the pair when both arms aborted', async () => {
  const { repoDir, cleanup } = setupRepoDir();
  try {
    writeWorkflowState(repoDir, {
      HOK_1: {
        pr: 101,
        branch: 'task/primary',
        updated: '2026-07-01T00:00:00Z',
        challengePairId: 'pair-both',
        challengeRole: 'primary',
        challengeModel: 'gpt-5.5',
        evalCompleted: true,
        challengeAborted: 'terminal_stage_failure:tool-use-unsupported',
        challengeAbortedStage: 'coding',
      },
      HOK_1_c: {
        branch: 'task/primary-challenger',
        updated: '2026-07-01T00:00:00Z',
        challengePairId: 'pair-both',
        challengeRole: 'challenger',
        challengeModel: 'qwen-2.5-coder-32b',
        challengeAborted: 'terminal_stage_failure:tool-use-unsupported',
        challengeAbortedStage: 'coding',
      },
    });

    const result = await resolveUnresolvablePair({ pairId: 'pair-both', repoDir });
    assert.equal(result.status, 'resolved');
  } finally {
    cleanup();
  }
});

test('resolver skips aborted pair when lone surviving PR has not persisted eval', async () => {
  const { repoDir, cleanup } = setupRepoDir();
  try {
    writeWorkflowState(repoDir, {
      HOK_1: {
        pr: 101,
        branch: 'task/primary',
        updated: '2026-07-01T00:00:00Z',
        challengePairId: 'pair-abort',
        challengeRole: 'primary',
        challengeModel: 'gpt-5.5',
        challengeAborted: 'Native coding failed: quarantined peer',
      },
      HOK_1_c: {
        branch: 'task/primary-challenger',
        updated: '2026-07-01T00:00:00Z',
        challengePairId: 'pair-abort',
        challengeRole: 'challenger',
        challengeModel: 'qwen-2.5-coder-32b',
        challengeAborted: 'terminal_stage_failure:tool-use-unsupported',
        challengeAbortedDetail: '404 No endpoints found that support tool use',
        challengeAbortedStage: 'coding',
      },
    });

    const result = await resolveUnresolvablePair({ pairId: 'pair-abort', repoDir });

    assert.equal(result.status, 'skipped');
    assert.match(result.reason, /surviving arm has not persisted an eval/);
    assert.equal(readChallengeComparisons(join(repoDir, '.wavemill', 'evals')).length, 0);
  } finally {
    cleanup();
  }
});

test('resolver writes forfeit when a sibling challenge-aborted and survivor completed eval', async () => {
  const { repoDir, cleanup } = setupRepoDir();
  try {
    writeWorkflowState(repoDir, {
      HOK_1: {
        pr: 101,
        branch: 'task/primary',
        updated: '2026-07-01T00:00:00Z',
        challengePairId: 'pair-abort',
        challengeRole: 'primary',
        challengeModel: 'gpt-5.5',
        evalCompleted: true,
      },
      HOK_1_c: {
        pr: 102,
        branch: 'task/primary-challenger',
        updated: '2026-07-01T00:00:00Z',
        challengePairId: 'pair-abort',
        challengeRole: 'challenger',
        challengeModel: 'qwen-2.5-coder-32b',
        challengeAborted: 'terminal_stage_failure:tool-use-unsupported',
        challengeAbortedDetail: '404 No endpoints found that support tool use',
        challengeAbortedStage: 'coding',
      },
    });

    const result = await resolveUnresolvablePair({ pairId: 'pair-abort', repoDir });

    assert.equal(result.status, 'resolved');
    assert.equal(result.reason, 'sibling-challenge-aborted');
    assert.equal(result.outcome, 'forfeit');
    assert.equal(result.record.winner, 'primary');
    assert.equal(result.record.terminalReason, 'challenger_challenge_aborted');
    assert.equal(result.record.primaryEvalScore, null);
    assert.equal(result.record.challengerEvalScore, null);
    assert.equal(result.record.challengerCompleted, false);
    assert.equal(result.record.armFailures?.[0].model, 'qwen-2.5-coder-32b');
    assert.equal(result.record.armFailures?.[0].failureKind, 'tool-use-unsupported');
    assert.equal(result.record.armFailures?.[0].faultClass, 'selection-fault');
    assert.match(result.record.rationale, /qwen-2\.5-coder-32b/);
    assert.match(result.record.rationale, /tool-use-unsupported/);
  } finally {
    cleanup();
  }
});

test('resolver restores a cleaned aborted challenger from archived evidence', async () => {
  const { repoDir, cleanup } = setupRepoDir();
  try {
    const mirroredReason = 'terminal_stage_failure:native-provider-error';
    const mirroredDetail = 'Native coding failed in features/pair-cleaned-challenger/.coding-failure-handoff.json';
    writeWorkflowState(repoDir, {
      HOK_1: {
        pr: 1312,
        branch: 'task/pair-cleaned',
        updated: '2026-09-03T02:58:08Z',
        challengePairId: 'pair-cleaned',
        challengeRole: 'primary',
        challengeModel: 'gpt-5.5',
        evalCompleted: true,
        challengeAborted: mirroredReason,
        challengeAbortedDetail: mirroredDetail,
        challengeAbortedStage: 'implementation',
      },
    });
    const archiveDir = join(repoDir, '.wavemill', 'evals', 'artifacts', 'pair-cleaned_c');
    mkdirSync(archiveDir, { recursive: true });
    writeFileSync(join(archiveDir, '.challenge-aborted.json'), JSON.stringify({
      pairId: 'pair-cleaned',
      model: 'llama-4-scout',
      reason: mirroredReason,
      detail: mirroredDetail,
      stage: 'implementation',
      abortedAt: '2026-09-03T01:52:40Z',
    }));

    const result = await resolveUnresolvablePair({ pairId: 'pair-cleaned', repoDir });

    assert.equal(result.status, 'resolved');
    assert.equal(result.reason, 'sibling-challenge-aborted');
    assert.equal(result.outcome, 'forfeit');
    assert.equal(result.record.winner, 'primary');
    assert.equal(result.record.primaryModel, 'gpt-5.5');
    assert.equal(result.record.challengerModel, 'llama-4-scout');
    assert.equal(result.record.terminalReason, 'challenger_challenge_aborted');
    assert.equal(result.record.armFailures?.length, 1);
    assert.equal(result.record.armFailures?.[0]?.side, 'challenger');
    assert.equal(result.record.armFailures?.[0]?.model, 'llama-4-scout');
    assert.match(result.record.rationale, /surviving primary side wins by forfeit/);
  } finally {
    cleanup();
  }
});

test('resolver forfeits to the primary when a challenger exhausts transient-provider retries', async () => {
  // HOK-2885 shape: a native challenger stalls upstream, exhausts the bounded
  // phase-relaunch budget, and is aborted single-side with a retry_exhausted
  // reason (usually before any PR exists). The healthy primary keeps its eval
  // and must win by forfeit, with the failure attributed as a provider fault.
  const { repoDir, cleanup } = setupRepoDir();
  try {
    writeWorkflowState(repoDir, {
      HOK_1: {
        pr: 101,
        branch: 'task/primary',
        updated: '2026-07-01T00:00:00Z',
        challengePairId: 'pair-transient',
        challengeRole: 'primary',
        challengeModel: 'claude-opus-4-7',
        evalCompleted: true,
      },
      HOK_1_c: {
        branch: 'task/primary-challenger',
        updated: '2026-07-01T00:00:00Z',
        challengePairId: 'pair-transient',
        challengeRole: 'challenger',
        challengeModel: 'llama-4-maverick',
        challengeAborted: 'retry_exhausted:provider-transient-error',
        challengeAbortedDetail:
          'Challenger coding phase failed on a transient provider error after 3/3 relaunches (attempts=3): Upstream idle timeout exceeded',
        challengeAbortedStage: 'implementation',
      },
    });

    const result = await resolveUnresolvablePair({ pairId: 'pair-transient', repoDir });

    assert.equal(result.status, 'resolved');
    assert.equal(result.reason, 'sibling-challenge-aborted');
    assert.equal(result.outcome, 'forfeit');
    assert.equal(result.record.winner, 'primary');
    assert.equal(result.record.terminalReason, 'challenger_challenge_aborted');
    assert.equal(result.record.challengerCompleted, false);
    assert.equal(result.record.armFailures?.[0].side, 'challenger');
    assert.equal(result.record.armFailures?.[0].model, 'llama-4-maverick');
    assert.equal(result.record.armFailures?.[0].failureKind, 'provider-transient-error');
    assert.equal(result.record.armFailures?.[0].faultClass, 'provider-fault');
  } finally {
    cleanup();
  }
});

test('resolver writes double-forfeit when both aborted arms have no completed evals but both produced PRs', async () => {
  const { repoDir, cleanup } = setupRepoDir();
  try {
    writeWorkflowState(repoDir, {
      HOK_1: {
        pr: 101,
        branch: 'task/primary',
        updated: '2026-07-01T00:00:00Z',
        challengePairId: 'pair-abort',
        challengeRole: 'primary',
        challengeModel: 'gpt-5.5',
        challengeAborted: 'Native coding failed: context overflow',
      },
      HOK_1_c: {
        pr: 102,
        branch: 'task/primary-challenger',
        updated: '2026-07-01T00:00:00Z',
        challengePairId: 'pair-abort',
        challengeRole: 'challenger',
        challengeModel: 'qwen-2.5-coder-32b',
        challengeAborted: 'Native coding failed: no endpoints support tool use',
      },
    });

    const result = await resolveUnresolvablePair({ pairId: 'pair-abort', repoDir });

    assert.equal(result.status, 'resolved');
    assert.equal(result.outcome, 'double-forfeit');
    assert.equal(result.record.terminalReason, 'both_challenge_aborted');
  } finally {
    cleanup();
  }
});

test('resolver and gate agree on aborted pair reason and unblock after resolution', async () => {
  const { repoDir, cleanup } = setupRepoDir({ challenge: { autoMergeWinner: true } });
  try {
    writeWorkflowState(repoDir, {
      HOK_1: {
        pr: 101,
        branch: 'task/primary',
        updated: '2026-07-01T00:00:00Z',
        challengePairId: 'pair-abort',
        challengeRole: 'primary',
        challengeModel: 'gpt-5.5',
        evalCompleted: true,
        challengeAborted: 'Native coding failed: quarantined peer',
      },
      HOK_1_c: {
        branch: 'task/primary-challenger',
        updated: '2026-07-01T00:00:00Z',
        challengePairId: 'pair-abort',
        challengeRole: 'challenger',
        challengeModel: 'qwen-2.5-coder-32b',
        challengeAborted: 'Native coding failed: no endpoints support tool use',
      },
    });

    const blocked = await applyChallengePairGates(
      [makeWorkItem(101, 'task/primary', 'pair-abort')],
      [],
      repoDir,
      { remoteBranches: ['task/primary'], coolOffSeconds: 0 },
    );
    assert.equal(blocked.eligible.length, 0);
    assert.equal(blocked.blocked[0]?.reason, 'challenge:pair-unresolved:both-challenge-aborted');

    const resolution = await resolveUnresolvablePair({ pairId: 'pair-abort', repoDir });
    assert.equal(resolution.status, 'resolved');

    const unblocked = await applyChallengePairGates(
      [makeWorkItem(101, 'task/primary', 'pair-abort')],
      [],
      repoDir,
      { remoteBranches: ['task/primary'], coolOffSeconds: 0 },
    );
    assert.equal(unblocked.eligible.length, 1);
    assert.equal(unblocked.blocked.length, 0);
  } finally {
    cleanup();
  }
});
test('resolver treats a removed primary with stale refs as orphan-sibling', async () => {
  const { repoDir, cleanup } = setupRepoDir({ challenge: { autoMergeWinner: true } });
  try {
    writeWorkflowState(repoDir, {
      HOK_1_c: {
        pr: 1130,
        branch: 'task/challenge-intent-is-rewritten-challenger',
        updated: '2026-08-17T12:00:00Z',
        challengePairId: 'pair-2767',
        challengeRole: 'challenger',
        challengeModel: 'claude-opus-4-8',
        evalCompleted: true,
      },
    });

    const resolution = await resolveUnresolvablePair({
      pairId: 'pair-2767',
      repoDir,
      remoteBranches: [
        'task/challenge-intent-is-rewritten',
        'task/challenge-intent-is-rewritten-challenger',
      ],
      now: () => new Date('2026-08-17T12:02:00Z'),
    });

    assert.equal(resolution.status, 'resolved');
    assert.equal(resolution.reason, 'orphan-sibling');
    assert.equal(resolution.outcome, 'forfeit');
    assert.equal(resolution.record.winner, 'challenger');

    const gate = await applyChallengePairGates(
      [makeWorkItem(1130, 'task/challenge-intent-is-rewritten-challenger', 'pair-2767')],
      [],
      repoDir,
      {
        remoteBranches: [
          'task/challenge-intent-is-rewritten',
          'task/challenge-intent-is-rewritten-challenger',
        ],
        coolOffSeconds: 0,
      },
    );

    assert.equal(gate.eligible.length, 1);
    assert.equal(gate.eligible[0].pr.number, 1130);
    assert.equal(gate.blocked.length, 0);
  } finally {
    cleanup();
  }
});

test('resolver keeps both tracked arms unresolved even with stale refs', async () => {
  const { repoDir, cleanup } = setupRepoDir();
  try {
    writeWorkflowState(repoDir, {
      HOK_1: {
        pr: 101,
        branch: 'task/pair-primary',
        updated: '2026-07-01T00:00:00Z',
        challengePairId: 'pair-1',
        challengeRole: 'primary',
        challengeModel: 'gpt-5.5',
        evalCompleted: true,
      },
      HOK_1_c: {
        pr: 102,
        branch: 'task/pair-primary-challenger',
        updated: '2026-07-01T00:00:00Z',
        challengePairId: 'pair-1',
        challengeRole: 'challenger',
        challengeModel: 'claude-opus-4-8',
        evalCompleted: true,
      },
    });

    const result = await resolveUnresolvablePair({
      pairId: 'pair-1',
      repoDir,
      remoteBranches: ['task/pair-primary', 'task/pair-primary-challenger'],
      now: () => new Date('2026-07-01T00:02:00Z'),
    });

    assert.equal(result.status, 'skipped');
    assert.match(result.reason, /not currently unresolvable/);
  } finally {
    cleanup();
  }
});

test('resolver dry run reports orphan-sibling without writing a comparison', async () => {
  const { repoDir, cleanup } = setupRepoDir();
  try {
    writeWorkflowState(repoDir, {
      HOK_1_c: {
        pr: 102,
        branch: 'task/pair-primary-challenger',
        updated: '2026-07-01T00:00:00Z',
        challengePairId: 'pair-1',
        challengeRole: 'challenger',
        challengeModel: 'claude-opus-4-8',
        evalCompleted: true,
      },
    });

    const result = await resolveUnresolvablePair({
      pairId: 'pair-1',
      repoDir,
      dryRun: true,
      remoteBranches: ['task/pair-primary', 'task/pair-primary-challenger'],
      now: () => new Date('2026-07-01T00:02:00Z'),
    });

    assert.equal(result.status, 'resolved');
    assert.equal(result.dryRun, true);
    assert.equal(readChallengeComparisons(join(repoDir, '.wavemill', 'evals')).length, 0);
  } finally {
    cleanup();
  }
});

test('resolver defers a pair whose challenger is an awaiting_fork arm (HOK-2813)', async () => {
  const { repoDir, cleanup } = setupRepoDir();
  try {
    const tasks = {
      HOK_9: {
        pr: 900,
        branch: 'task/deferred-primary',
        updated: '2026-07-01T00:00:00Z',
        challengePairId: 'pair-deferred',
        challengeRole: 'primary',
        challengeModel: 'gpt-5.5',
        evalCompleted: true,
        challengeArms: [{
          key: 'HOK_9_c',
          slug: 'deferred-primary-challenger',
          branch: 'task/deferred-primary-challenger',
          role: 'challenger',
          variedStage: 'review',
          challengeArmState: 'awaiting_fork',
        }],
      },
    };
    writeWorkflowState(repoDir, tasks);

    // Well past the orphan grace window, and even with an explicit reason:
    // the pending arm must keep the pair open.
    const detected = await resolveUnresolvablePair({
      pairId: 'pair-deferred',
      repoDir,
      now: () => new Date('2026-07-17T12:00:00Z'),
    });
    const forced = await resolveUnresolvablePair({
      pairId: 'pair-deferred',
      repoDir,
      reason: 'orphan-sibling',
      now: () => new Date('2026-07-17T12:00:00Z'),
    });

    assert.equal(detected.status, 'skipped');
    assert.match((detected as { reason: string }).reason, /awaiting fork/);
    assert.equal(forced.status, 'skipped');
    assert.equal(readChallengeComparisons(join(repoDir, '.wavemill', 'evals')).length, 0);
    // Pairing metadata must be untouched.
    const state = JSON.parse(readFileSync(join(repoDir, '.wavemill', 'workflow-state.json'), 'utf-8'));
    assert.deepEqual(state.tasks, tasks);
  } finally {
    cleanup();
  }
});

// ── HOK-3128: a no-PR arm that stops progressing must release its sibling ──

function stalledPairTasks(challengerOverrides: Record<string, unknown> = {}, primaryOverrides: Record<string, unknown> = {}) {
  return {
    'HOK-3121': {
      pr: 1537,
      branch: 'task/pollution',
      updated: '2026-09-30T10:00:00Z',
      challengePairId: 'HOK-3121',
      challengeRole: 'primary',
      challengeModel: 'claude-opus-5-5',
      evalCompleted: true,
      ...primaryOverrides,
    },
    'HOK-3121_c': {
      branch: 'task/pollution-challenger',
      updated: '2026-09-30T10:22:00Z',
      challengePairId: 'HOK-3121',
      challengeRole: 'challenger',
      challengeModel: 'qwen-3-coder',
      phase: 'coding',
      slug: 'pollution-challenger',
      ...challengerOverrides,
    },
  };
}

const exitedAgentProbe = () => ({
  issue: 'HOK-3121_c',
  computedAt: '2026-09-30T13:00:00.000Z',
  lastProgressAt: '2026-09-30T10:22:00.000Z',
  progressAgeMinutes: 158,
  sources: [],
  agentState: null,
  agentRecord: null,
  controllerState: null,
  agentIdle: true,
  terminal: false,
  terminalIdle: false,
  agentProcessLive: null,
  stalled: true,
  stallMinutes: 30,
  blockingPrompt: null,
});

function readTasks(repoDir: string): Record<string, Record<string, unknown>> {
  return JSON.parse(readFileSync(join(repoDir, '.wavemill', 'workflow-state.json'), 'utf-8')).tasks;
}

test('resolver auto-detects a stalled no-PR challenger, stamps it and forfeits to the primary (HOK-3128)', async () => {
  const { repoDir, cleanup } = setupRepoDir();
  try {
    writeWorkflowState(repoDir, stalledPairTasks());

    const result = await resolveUnresolvablePair({
      pairId: 'HOK-3121',
      repoDir,
      remoteBranches: ['task/pollution', 'task/pollution-challenger'],
      now: () => new Date('2026-09-30T13:00:00Z'),
      getSiblingProgress: exitedAgentProbe,
    });

    assert.equal(result.status, 'resolved');
    assert.equal(result.reason, 'sibling-stalled');
    assert.equal(result.outcome, 'forfeit');
    assert.equal(result.record.winner, 'primary');
    assert.equal(result.record.terminalReason, 'challenger_challenge_aborted');
    assert.equal(result.record.armFailures?.[0].failureKind, 'sibling-stalled');
    assert.equal(result.record.armFailures?.[0].faultClass, 'harness-fault');
    assert.equal(result.record.armFailures?.[0].stage, 'coding');
    assert.equal(readChallengeComparisons(join(repoDir, '.wavemill', 'evals')).length, 1);

    const tasks = readTasks(repoDir);
    assert.equal(tasks['HOK-3121_c'].challengeAborted, 'terminal_stage_failure:sibling-stalled');
    assert.match(String(tasks['HOK-3121_c'].challengeAbortedDetail), /no agent progress in phase coding/);
    assert.equal(tasks['HOK-3121_c'].challengeAbortedStage, 'coding');
    assert.equal(tasks['HOK-3121'].challengeAborted, undefined);
  } finally {
    cleanup();
  }
});

test('resolver leaves a progressing no-PR challenger alone (HOK-3128)', async () => {
  const { repoDir, cleanup } = setupRepoDir();
  try {
    writeWorkflowState(repoDir, stalledPairTasks());
    const result = await resolveUnresolvablePair({
      pairId: 'HOK-3121',
      repoDir,
      remoteBranches: [],
      now: () => new Date('2026-09-30T13:00:00Z'),
      getSiblingProgress: () => ({ ...exitedAgentProbe(), agentIdle: false, agentState: 'working', lastProgressAt: '2026-09-30T12:59:00.000Z' }),
    });
    assert.equal(result.status, 'skipped');
    assert.match(result.reason, /not currently unresolvable/);
    assert.equal(readTasks(repoDir)['HOK-3121_c'].challengeAborted, undefined);
  } finally {
    cleanup();
  }
});

test('resolver dry run for sibling-stalled neither stamps nor appends (HOK-3128)', async () => {
  const { repoDir, cleanup } = setupRepoDir();
  try {
    writeWorkflowState(repoDir, stalledPairTasks());
    const result = await resolveUnresolvablePair({
      pairId: 'HOK-3121',
      repoDir,
      dryRun: true,
      remoteBranches: [],
      now: () => new Date('2026-09-30T13:00:00Z'),
      getSiblingProgress: exitedAgentProbe,
    });
    assert.equal(result.status, 'resolved');
    assert.equal(result.dryRun, true);
    assert.equal(result.record.winner, 'primary');
    assert.equal(readChallengeComparisons(join(repoDir, '.wavemill', 'evals')).length, 0);
    assert.equal(readTasks(repoDir)['HOK-3121_c'].challengeAborted, undefined);
  } finally {
    cleanup();
  }
});

test('resolver skips sibling-stalled while the survivor has no eval yet (HOK-3128)', async () => {
  const { repoDir, cleanup } = setupRepoDir();
  try {
    writeWorkflowState(repoDir, stalledPairTasks({}, { evalCompleted: false }));
    const result = await resolveUnresolvablePair({
      pairId: 'HOK-3121',
      repoDir,
      remoteBranches: [],
      now: () => new Date('2026-09-30T13:00:00Z'),
      getSiblingProgress: exitedAgentProbe,
    });
    assert.equal(result.status, 'skipped');
    assert.match(result.reason, /stalled arm but the surviving arm has not persisted an eval/);
    assert.equal(readTasks(repoDir)['HOK-3121_c'].challengeAborted, undefined);
  } finally {
    cleanup();
  }
});

test('resolver never double-stamps an arm the monitor already aborted (HOK-3128)', async () => {
  const { repoDir, cleanup } = setupRepoDir();
  try {
    writeWorkflowState(repoDir, stalledPairTasks({
      challengeAborted: 'terminal_stage_failure:completion-protocol',
      challengeAbortedDetail: 'stage-exit-leftover relaunch exhausted',
      challengeAbortedStage: 'coding',
    }));
    let probed = false;
    const result = await resolveUnresolvablePair({
      pairId: 'HOK-3121',
      repoDir,
      remoteBranches: [],
      now: () => new Date('2026-09-30T13:00:00Z'),
      getSiblingProgress: () => { probed = true; return exitedAgentProbe(); },
    });
    assert.equal(result.status, 'resolved');
    assert.equal(result.reason, 'sibling-challenge-aborted');
    assert.equal(probed, false);
    assert.equal(result.record.armFailures?.[0].failureKind, 'completion-protocol');
    assert.equal(result.record.armFailures?.[0].faultClass, 'model-fault');
    assert.equal(readTasks(repoDir)['HOK-3121_c'].challengeAborted, 'terminal_stage_failure:completion-protocol');
  } finally {
    cleanup();
  }
});

// Acceptance (HOK-3602): after the monitor terminalizes a stage-exit-leftover
// challenger, the pair resolves as a forfeit and the green primary becomes
// merge-eligible.
test('stage-exit-leftover abort resolves the pair and releases the primary PR (HOK-3602)', async () => {
  const { repoDir, cleanup } = setupRepoDir({ challenge: { autoMergeWinner: true } });
  try {
    writeWorkflowState(repoDir, stalledPairTasks({
      challengeAborted: 'terminal_stage_failure:completion-protocol',
      challengeAbortedDetail: 'stage-exit-leftover exhausted after 1 attempt(s): uncommitted output',
      challengeAbortedStage: 'coding',
    }));
    const items = [makeWorkItem(1537, 'task/pollution', 'HOK-3121')];
    const gateOptions = {
      remoteBranches: ['task/pollution', 'task/pollution-challenger'],
      coolOffSeconds: 0,
      nowMs: () => Date.parse('2026-09-30T13:00:00Z'),
      getSiblingProgress: exitedAgentProbe,
    };

    const before = await applyChallengePairGates(items, [], repoDir, gateOptions);
    assert.equal(before.blocked[0]?.reason, 'challenge:pair-unresolved:sibling-challenge-aborted');

    const resolution = await resolveUnresolvablePair({ pairId: 'HOK-3121', repoDir, remoteBranches: [] });
    assert.equal(resolution.status, 'resolved');
    assert.equal(resolution.record.winner, 'primary');

    const after = await applyChallengePairGates(items, [], repoDir, gateOptions);
    assert.equal(after.blocked.length, 0);
    assert.deepEqual(after.eligible.map((item) => item.pr.number), [1537]);
  } finally {
    cleanup();
  }
});

test('tend backstop: a stalled challenger with no abort stamp still releases the primary (HOK-3128)', async () => {
  const { repoDir, cleanup } = setupRepoDir({ challenge: { autoMergeWinner: true } });
  try {
    writeWorkflowState(repoDir, stalledPairTasks());
    const items = [makeWorkItem(1537, 'task/pollution', 'HOK-3121')];
    const gateOptions = {
      remoteBranches: ['task/pollution', 'task/pollution-challenger'],
      coolOffSeconds: 0,
      nowMs: () => Date.parse('2026-09-30T13:00:00Z'),
      getSiblingProgress: exitedAgentProbe,
    };

    const before = await applyChallengePairGates(items, [], repoDir, gateOptions);
    assert.equal(before.blocked[0]?.reason, 'challenge:pair-unresolved:sibling-stalled');

    const resolution = await resolveUnresolvablePair({
      pairId: 'HOK-3121',
      repoDir,
      remoteBranches: [],
      now: () => new Date('2026-09-30T13:00:00Z'),
      getSiblingProgress: exitedAgentProbe,
    });
    assert.equal(resolution.status, 'resolved');

    const after = await applyChallengePairGates(items, [], repoDir, gateOptions);
    assert.deepEqual(after.eligible.map((item) => item.pr.number), [1537]);
  } finally {
    cleanup();
  }
});

/**
 * HOK-3147: a challenge pair whose challenger exhausted Ready while the
 * primary is green. The monitor stamps the challenger and closes its PR; the
 * resolver writes the terminal record; tend releases the primary.
 */
function readyExhaustedPairTasks(
  challengerOverrides: Record<string, unknown> = {},
  primaryOverrides: Record<string, unknown> = {},
) {
  return {
    'HOK-3145': {
      pr: 1560,
      branch: 'task/guard-native-tests',
      updated: '2026-10-01T20:12:00Z',
      challengePairId: 'HOK-3145',
      challengeRole: 'primary',
      challengeModel: 'claude-opus-5-5',
      evalCompleted: true,
      ...primaryOverrides,
    },
    'HOK-3145_c': {
      pr: 1559,
      branch: 'task/guard-native-tests-challenger',
      updated: '2026-10-01T21:32:00Z',
      challengePairId: 'HOK-3145',
      challengeRole: 'challenger',
      challengeModel: 'gpt-5.5',
      ...challengerOverrides,
    },
  };
}

const ROUTE_STAMP_ABORT = {
  challengeAborted: 'invalid_challenge:ready-transition-failed',
  challengeAbortedDetail: 'Ready passed but failed at route-stamp (review identity mismatch); re-checks exhausted 4/4',
  challengeAbortedStage: 'ready',
};

const RED_CHECK_ABORT = {
  challengeAborted: 'terminal_stage_failure:ready-exhausted',
  challengeAbortedDetail: 'Ready remediation exhausted: failed checks: unit (REPO_DIR is not defined)',
  challengeAbortedStage: 'ready',
};

test('resolver voids the pair when the challenger was retired for a route-stamp failure (HOK-3147)', async () => {
  const { repoDir, cleanup } = setupRepoDir();
  try {
    writeWorkflowState(repoDir, readyExhaustedPairTasks(ROUTE_STAMP_ABORT));
    const result = await resolveUnresolvablePair({ pairId: 'HOK-3145', repoDir });

    assert.equal(result.status, 'resolved');
    assert.equal(result.reason, 'sibling-challenge-aborted');
    assert.equal(result.outcome, 'invalid_challenge');
    assert.equal(result.record.comparisonOutcome, 'invalid_challenge');
    assert.equal(result.record.invalidChallenge, true);
    assert.equal(result.record.invalidChallengeReason, 'arm_infrastructure_failure');
    assert.equal(result.record.noComparisonReason, 'arm_infrastructure_failure');
    assert.equal(result.record.terminalReason, 'challenger_challenge_aborted');
    assert.equal(result.record.winner, undefined);
    assert.equal(result.record.armFailures?.[0].failureKind, 'ready-transition-failed');
    assert.equal(result.record.armFailures?.[0].faultClass, 'harness-fault');
    assert.match(result.record.invalidChallengeDetails ?? '', /route-stamp/);
    // Persisted, so the monitor's challenge_pair_record_exists short-circuits.
    assert.equal(readChallengeComparisons(join(repoDir, '.wavemill', 'evals')).length, 1);
  } finally {
    cleanup();
  }
});

test('resolver preserves the aborted eval typed challenge reason in the comparison', async () => {
  const { repoDir, cleanup } = setupRepoDir();
  try {
    writeWorkflowState(repoDir, readyExhaustedPairTasks(ROUTE_STAMP_ABORT));
    writeFileSync(join(repoDir, '.wavemill', 'evals', 'evals.jsonl'), `${JSON.stringify({
      id: 'eval-with-typed-challenge-reason',
      challengePairId: 'HOK-3145',
      challengeSide: 'challenger',
      invalidChallenge: true,
      challengeDivergenceReason: 'state_vs_derived_side_mismatch',
      nonRewardReason: { code: 'INVALID_CHALLENGE', message: 'challenge side disagreed with task identity' },
    })}\n`);

    const result = await resolveUnresolvablePair({ pairId: 'HOK-3145', repoDir });
    assert.equal(result.status, 'resolved');
    assert.equal(result.record.invalidChallengeReason, 'state_vs_derived_side_mismatch');
    assert.equal(result.record.noComparisonReason, 'state_vs_derived_side_mismatch');
  } finally {
    cleanup();
  }
});

test('resolver voids an infrastructure-retired pair without waiting on the survivor eval (HOK-3147)', async () => {
  const { repoDir, cleanup } = setupRepoDir();
  try {
    writeWorkflowState(repoDir, readyExhaustedPairTasks(ROUTE_STAMP_ABORT, { evalCompleted: false }));
    const result = await resolveUnresolvablePair({ pairId: 'HOK-3145', repoDir });

    assert.equal(result.status, 'resolved');
    assert.equal(result.outcome, 'invalid_challenge');
    assert.equal(result.record.primaryCompleted, false);
  } finally {
    cleanup();
  }
});

test('resolver forfeits to the primary when the challenger exhausted Ready on red checks (HOK-3147)', async () => {
  const { repoDir, cleanup } = setupRepoDir();
  try {
    writeWorkflowState(repoDir, readyExhaustedPairTasks(RED_CHECK_ABORT));
    const result = await resolveUnresolvablePair({ pairId: 'HOK-3145', repoDir });

    assert.equal(result.status, 'resolved');
    assert.equal(result.outcome, 'forfeit');
    assert.equal(result.record.winner, 'primary');
    assert.equal(result.record.terminalReason, 'challenger_challenge_aborted');
    assert.equal(result.record.armFailures?.[0].failureKind, 'ready-exhausted');
    assert.equal(result.record.armFailures?.[0].faultClass, 'model-fault');
    assert.equal(result.record.armFailures?.[0].stage, 'ready');
  } finally {
    cleanup();
  }
});

test('resolver still waits for the survivor eval before a ready-exhausted forfeit (HOK-3147)', async () => {
  const { repoDir, cleanup } = setupRepoDir();
  try {
    writeWorkflowState(repoDir, readyExhaustedPairTasks(RED_CHECK_ABORT, { evalCompleted: false }));
    const result = await resolveUnresolvablePair({ pairId: 'HOK-3145', repoDir });
    assert.equal(result.status, 'skipped');
  } finally {
    cleanup();
  }
});

test('resolver voids the pair symmetrically when the primary was retired (HOK-3147)', async () => {
  const { repoDir, cleanup } = setupRepoDir();
  try {
    writeWorkflowState(repoDir, readyExhaustedPairTasks({ evalCompleted: true }, { ...ROUTE_STAMP_ABORT, evalCompleted: false }));
    const result = await resolveUnresolvablePair({ pairId: 'HOK-3145', repoDir });

    assert.equal(result.status, 'resolved');
    assert.equal(result.outcome, 'invalid_challenge');
    assert.equal(result.record.terminalReason, 'primary_challenge_aborted');
    assert.equal(result.record.armFailures?.[0].side, 'primary');
  } finally {
    cleanup();
  }
});

// HOK-3154: a challenge arm refused by the review gate is retired through the
// pending-ready-recheck path. The resolver treats the resulting stamp exactly
// like HOK-3147's ready-exhausted shapes (prefix-driven), so a dedicated
// resolver test ensures the new causes flow through the right outcome.
//
// HOK-3169: `review-malformed-response` is now an infra category and never
// reaches a `terminal_stage_failure:*` stamp through the review-gate path.
// The resolver's model-forfeit branch still has to handle a terminal review
// stamp — `review-no-output` is the current representative (same `model-fault`
// classification per arm-failure-taxonomy.ts).
const REVIEW_NO_OUTPUT_FORFEIT = {
  challengeAborted: 'terminal_stage_failure:review-no-output',
  challengeAbortedDetail: 'Ready launch refused: review verdict does not pass; failureCategory=review-no-output',
  challengeAbortedStage: 'review',
};

const REVIEW_IDENTITY_MISMATCH = {
  challengeAborted: 'invalid_challenge:review-identity-mismatch',
  challengeAbortedDetail: 'Ready launch refused: reviewer identity disagreed with assignment',
  challengeAbortedStage: 'review',
};

test('resolver voids the pair when the challenger was retired for review-identity-mismatch (HOK-3154)', async () => {
  const { repoDir, cleanup } = setupRepoDir();
  try {
    writeWorkflowState(repoDir, readyExhaustedPairTasks(REVIEW_IDENTITY_MISMATCH));
    const result = await resolveUnresolvablePair({ pairId: 'HOK-3145', repoDir });

    assert.equal(result.status, 'resolved');
    assert.equal(result.reason, 'sibling-challenge-aborted');
    assert.equal(result.outcome, 'invalid_challenge');
    assert.equal(result.record.comparisonOutcome, 'invalid_challenge');
    assert.equal(result.record.invalidChallenge, true);
    assert.equal(result.record.invalidChallengeReason, 'arm_infrastructure_failure');
    assert.equal(result.record.terminalReason, 'challenger_challenge_aborted');
    assert.equal(result.record.winner, undefined);
    assert.equal(result.record.armFailures?.[0].failureKind, 'review-identity-mismatch');
    assert.equal(result.record.armFailures?.[0].faultClass, 'harness-fault');
  } finally {
    cleanup();
  }
});

test('resolver forfeits to the primary when the challenger was retired for a proven terminal review failure (HOK-3154, HOK-3169)', async () => {
  const { repoDir, cleanup } = setupRepoDir();
  try {
    writeWorkflowState(repoDir, readyExhaustedPairTasks(REVIEW_NO_OUTPUT_FORFEIT));
    const result = await resolveUnresolvablePair({ pairId: 'HOK-3145', repoDir });

    assert.equal(result.status, 'resolved');
    assert.equal(result.outcome, 'forfeit');
    assert.equal(result.record.winner, 'primary');
    assert.equal(result.record.terminalReason, 'challenger_challenge_aborted');
    assert.equal(result.record.armFailures?.[0].failureKind, 'review-no-output');
    assert.equal(result.record.armFailures?.[0].faultClass, 'model-fault');
    assert.equal(result.record.armFailures?.[0].stage, 'review');
  } finally {
    cleanup();
  }
});

test('resolver voids the pair symmetrically when the primary was retired for review-identity-mismatch (HOK-3154)', async () => {
  const { repoDir, cleanup } = setupRepoDir();
  try {
    writeWorkflowState(repoDir, readyExhaustedPairTasks({ evalCompleted: true }, { ...REVIEW_IDENTITY_MISMATCH, evalCompleted: false }));
    const result = await resolveUnresolvablePair({ pairId: 'HOK-3145', repoDir });

    assert.equal(result.status, 'resolved');
    assert.equal(result.outcome, 'invalid_challenge');
    assert.equal(result.record.terminalReason, 'primary_challenge_aborted');
    assert.equal(result.record.armFailures?.[0].side, 'primary');
  } finally {
    cleanup();
  }
});

for (const [label, abort, expectedOutcome] of [
  ['red check', RED_CHECK_ABORT, 'forfeit'],
  ['route-stamp', ROUTE_STAMP_ABORT, 'invalid_challenge'],
] as const) {
  test(`acceptance: challenger Ready exhausted on ${label} → primary merge-eligible on the next tend poll (HOK-3147)`, async () => {
    const { repoDir, cleanup } = setupRepoDir({ challenge: { autoMergeWinner: true } });
    try {
      writeWorkflowState(repoDir, readyExhaustedPairTasks(abort));
      const primaryItem = makeWorkItem(1560, 'task/guard-native-tests', 'HOK-3145');
      const challengerItem = makeWorkItem(1559, 'task/guard-native-tests-challenger', 'HOK-3145');
      const gateOptions = { remoteBranches: [], coolOffSeconds: 0 };

      // Before the resolver runs, the stamp alone makes the pair unresolvable
      // rather than `no-comparison`.
      const before = await applyChallengePairGates([primaryItem], [], repoDir, gateOptions);
      assert.equal(before.blocked[0]?.reason, 'challenge:pair-unresolved:sibling-challenge-aborted');

      const resolution = await resolveUnresolvablePair({ pairId: 'HOK-3145', repoDir });
      assert.equal(resolution.status, 'resolved');
      assert.equal(resolution.outcome, expectedOutcome);

      // The monitor closed the challenger PR, so only the primary is open.
      const after = await applyChallengePairGates([primaryItem], [], repoDir, gateOptions);
      assert.equal(after.blocked.length, 0);
      assert.deepEqual(after.eligible.map((item) => item.pr.number), [1560]);

      // The retired challenger never becomes merge-eligible.
      const both = await applyChallengePairGates([primaryItem, challengerItem], [], repoDir, gateOptions);
      assert.equal(both.eligible.some((item) => item.pr.number === 1559), false);
    } finally {
      cleanup();
    }
  });
}

// protects: captured HOK-3076_c repeated module-load faults never manufacture a model loss.
test('schema-validated HOK-3076_c replay keeps repeated harness failures unattributed', async () => {
  const {repoDir,cleanup} = setupRepoDir();
  try {
    for (const [attempt,reason] of historicalEvalFailure.attemptReasons.entries()) {
      const decision = classifyFailure({stage:'eval',challengeArm:true,job:{reason,exitCode:1,excerpt:historicalEvalFailure.excerpt}});
      assert.equal(decision.class,'retryable');
      assert.equal(decision.attribution,'unattributed');
      const pair = historicalEvalFailure.pairId;
      const state = buildWorkflowState({
        [pair]:{phase:'ready',pr:101,challenge:true,challengePairId:pair,challengeRole:'primary',challengeModel:'claude-sonnet-4-6',evalCompleted:true},
        [historicalEvalFailure.taskId]:{phase:'ready',pr:102,challenge:true,challengePairId:pair,challengeRole:'challenger',challengeModel:'claude-haiku-4-5-20251001',evalFailed:true,evalHardFailureRetryCount:attempt+1},
      });
      writeFileSync(join(repoDir,'.wavemill/workflow-state.json'),JSON.stringify(state));
      const result = await resolveUnresolvablePair({pairId:pair,repoDir,reason:'sibling-eval-hard-failed'});
      assert.equal(result.status,'skipped');
      assert.equal(readChallengeComparisons(join(repoDir,'.wavemill/evals')).length,0);
    }
  } finally {cleanup();}
});

// protects: a terminal eval without execution attribution cannot turn into a model win.
test('unattributed terminal eval abort resolves neutrally through the existing invalid-challenge path', async () => {
  const {repoDir,cleanup} = setupRepoDir();
  try {
    const decision = classifyFailure({stage:'eval',failureKind:'ready-exhausted',challengeArm:true});
    assert.equal(decision.class,'terminal');
    assert.equal(decision.attribution,'unattributed');
    const pair = 'HOK-3076';
    const state = buildWorkflowState({
      [pair]:{phase:'ready',pr:101,challenge:true,challengePairId:pair,challengeRole:'primary',challengeModel:'claude-sonnet-4-6',evalCompleted:true},
      [pair+'_c']:{phase:'ready',pr:102,challenge:true,challengePairId:pair,challengeRole:'challenger',challengeModel:'claude-haiku-4-5-20251001',challengeAborted:'invalid_challenge:'+decision.failureKind},
    });
    writeFileSync(join(repoDir,'.wavemill/workflow-state.json'),JSON.stringify(state));
    const result = await resolveUnresolvablePair({pairId:pair,repoDir,reason:'sibling-challenge-aborted'});
    assert.equal(result.status,'resolved');
    if (result.status === 'resolved') assert.equal(result.outcome,'invalid_challenge');
    const records = readChallengeComparisons(join(repoDir,'.wavemill/evals'));
    assert.equal(records.length,1);
    assert.equal(records[0].comparisonOutcome,'invalid_challenge');
    assert.equal(records[0].winner,undefined);
  } finally {cleanup();}
});
