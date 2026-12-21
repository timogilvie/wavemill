/**
 * Tests for stage-result module (HOK-1192)
 *
 * Covers read/write/update helpers, atomic writes, malformed input handling,
 * artifact round-trips, and backward compatibility.
 */

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { execFileSync } from 'node:child_process';
import { buildWorkflowState } from '../../tests/lib/task-builder.ts';
import { appendOwnershipRow } from './session-ownership.ts';
import { fileURLToPath } from 'node:url';
import { MERGE_QUEUE_STATES } from './merge-queue.ts';

import {
  bindStageAttempt,
  withStageResultRunFence,
  appendReviewIteration,
  appendToolReviewIterationToFeatureDir,
  appendToolReviewIteration,
  latestToolIterationAtHead,
  existingReviewIterations,
  nextReviewIterationNumber,
  stageResultRunIdentity,
  writeStageResult,
  writeStageResultWithHistory,
  readStageResult,
  readAllStageResults,
  updateStageResult,
  executionTruthFields,
  extractReviewOutcome,
  getResultFilePath,
  isInfrastructureReviewFailure,
  isValidBlockerDismissal,
  isValidStage,
  isValidStatus,
  reviewEffectiveBlockerCount,
  reviewOutcomePassesReadyGate,
  reconcileReviewBlockers,
  reviewResultPassed,
  NATIVE_CONTEXT_WINDOW_EXCEEDED_CATEGORY,
  PROVIDER_CREDIT_EXHAUSTED_CATEGORY,
  decideReviewFinished,
} from './stage-result.ts';
import type {
  StageResult,
  PlanningArtifacts,
  CodingArtifacts,
  ReviewArtifacts,
  ReadyArtifacts,
  ReviewIterationRecord,
} from './stage-result.ts';

let testDir: string;

async function createTestDir(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), 'stage-result-test-'));
}

function makeResult(overrides: Partial<StageResult> = {}): StageResult {
  return {
    stage: 'planning',
    status: 'running',
    startedAt: '2026-04-09T10:00:00Z',
    finishedAt: null,
    agent: 'claude',
    model: 'claude-opus-4-6',
    notes: '',
    ...overrides,
  };
}

// ────────────────────────────────────────────────────────────────
// getResultFilePath
// ────────────────────────────────────────────────────────────────

describe('getResultFilePath', () => {
  it('returns correct path for each stage', () => {
    assert.equal(getResultFilePath('/tmp/feat', 'planning'), '/tmp/feat/.planning-result.json');
    assert.equal(getResultFilePath('/tmp/feat', 'coding'), '/tmp/feat/.coding-result.json');
    assert.equal(getResultFilePath('/tmp/feat', 'review'), '/tmp/feat/.review-result.json');
    assert.equal(getResultFilePath('/tmp/feat', 'ready'), '/tmp/feat/.ready-result.json');
  });
});

// ────────────────────────────────────────────────────────────────
// writeStageResult + readStageResult round-trip
// ────────────────────────────────────────────────────────────────

describe('writeStageResult and readStageResult', () => {
  beforeEach(async () => { testDir = await createTestDir(); });
  afterEach(async () => { await fs.rm(testDir, { recursive: true, force: true }); });

  it('round-trips a basic result', async () => {
    const result = makeResult();
    await writeStageResult(testDir, result);

    const read = await readStageResult(testDir, 'planning');
    assert.deepEqual(read, result);
  });

  it('rejects malformed blocker resolutions and accepts the documented shape', async () => {
    const priorBlockers = [{ id: 'rb-1', description: 'previous blocker' }];
    const malformed = makeResult({ stage: 'review', artifacts: { type: 'review', priorBlockers,
      blockerResolutions: [{ obligationId: 'rb-1', resolution: 'fixed', evidence: 'enough evidence here' }] } as unknown as StageResult['artifacts'] });
    await assert.rejects(writeStageResult(testDir, malformed), /Invalid stage result: blockerResolutions.*\{ id, status/);

    const shortEvidence = makeResult({ stage: 'review', artifacts: { type: 'review', priorBlockers,
      blockerResolutions: [{ id: 'rb-1', status: 'fixed', evidence: 'x' }] } as unknown as StageResult['artifacts'] });
    await assert.rejects(writeStageResult(testDir, shortEvidence), /Invalid stage result: blockerResolutions/);

    const withoutObligations = makeResult({ stage: 'review', artifacts: { type: 'review', priorBlockers: [],
      blockerResolutions: [{ obligationId: 'rb-unknown', resolution: 'fixed', evidence: 'The old row was removed.' }] } as unknown as StageResult['artifacts'] });
    await assert.rejects(writeStageResult(testDir, withoutObligations), /unrecognized id/);

    const duplicate = makeResult({ stage: 'review', artifacts: { type: 'review', priorBlockers,
      blockerResolutions: [
        { id: 'rb-1', status: 'fixed', evidence: 'enough evidence here' },
        { id: 'rb-1', status: 'fixed', evidence: 'enough evidence here' },
      ] } as unknown as StageResult['artifacts'] });
    await assert.rejects(writeStageResult(testDir, duplicate), /duplicate resolution id/);

    const valid = makeResult({ stage: 'review', artifacts: { type: 'review', priorBlockers,
      blockerResolutions: [{ id: 'rb-1', status: 'fixed', evidence: 'enough evidence here' }] } as unknown as StageResult['artifacts'] });
    await writeStageResult(testDir, valid);
  });

  it('rejects malformed blocker resolutions through updateStageResult', async () => {
    await writeStageResult(testDir, makeResult({ stage: 'review', artifacts: { type: 'review', priorBlockers: [] } as unknown as StageResult['artifacts'] }));
    await assert.rejects(updateStageResult(testDir, 'review', { artifacts: { type: 'review', priorBlockers: [{ id: 'rb-1', description: 'previous blocker' }],
      blockerResolutions: [{ obligationId: 'rb-1', resolution: 'fixed', evidence: 'enough evidence here' }] } as unknown as StageResult['artifacts'] }), /Invalid stage result: blockerResolutions/);
  });

  it('validates resolutions against attached obligations omitted by a replacement update', async () => {
    const priorBlockers = [{ id: 'rb-attached', description: 'previous blocker' }];
    await writeStageResult(testDir, makeResult({ stage: 'review', artifacts: {
      type: 'review', priorBlockers,
    } as unknown as StageResult['artifacts'] }));

    await assert.rejects(updateStageResult(testDir, 'review', { artifacts: {
      type: 'review', blockerResolutions: [{ obligationId: 'rb-attached', resolution: 'fixed', evidence: 'enough evidence here' }],
    } as unknown as StageResult['artifacts'] }), /Invalid stage result: blockerResolutions/);

    const stored = await readStageResult(testDir, 'review');
    assert.deepEqual((stored?.artifacts as ReviewArtifacts).priorBlockers, priorBlockers);
  });

  it('accepts a valid partial account at write while the ready gate owns complete coverage', async () => {
    const result = makeResult({ stage: 'review', artifacts: { type: 'review', priorBlockers: [
      { id: 'rb-first', description: 'first blocker' },
      { id: 'rb-second', description: 'second blocker' },
    ], blockerResolutions: [
      { id: 'rb-first', status: 'fixed', evidence: 'Verified the first blocker is fixed.' },
    ] } as unknown as StageResult['artifacts'] });
    await writeStageResult(testDir, result);
    const stored = await readStageResult(testDir, 'review');
    assert.equal((stored?.artifacts as ReviewArtifacts).blockerResolutions?.length, 1);
  });

  it('keeps stored obligations when an update supplies an empty priorBlockers list', async () => {
    const priorBlockers = [{ id: 'rb-kept', description: 'previous blocker' }];
    await writeStageResult(testDir, makeResult({ stage: 'review', artifacts: {
      type: 'review', priorBlockers,
    } as unknown as StageResult['artifacts'] }));

    await updateStageResult(testDir, 'review', { artifacts: {
      type: 'review', priorBlockers: [], blockerResolutions: [],
    } as unknown as StageResult['artifacts'] });
    let stored = await readStageResult(testDir, 'review');
    assert.deepEqual((stored?.artifacts as ReviewArtifacts).priorBlockers, priorBlockers);

    await assert.rejects(updateStageResult(testDir, 'review', { artifacts: {
      type: 'review', priorBlockers: [],
      blockerResolutions: [{ obligationId: 'rb-kept', resolution: 'fixed', evidence: 'enough evidence here' }],
    } as unknown as StageResult['artifacts'] }), /unrecognized id.*open obligation id\(s\): rb-kept/);
    stored = await readStageResult(testDir, 'review');
    assert.deepEqual((stored?.artifacts as ReviewArtifacts).priorBlockers, priorBlockers);
  });

  it('rejects a write that swaps stored obligations for its own to resolve them', async () => {
    const priorBlockers = [{ id: 'rb-real', description: 'previous blocker' }];
    await writeStageResult(testDir, makeResult({ stage: 'review', artifacts: {
      type: 'review', priorBlockers,
    } as unknown as StageResult['artifacts'] }));

    await assert.rejects(writeStageResult(testDir, makeResult({ stage: 'review', artifacts: {
      type: 'review', priorBlockers: [{ id: 'rb-invented', description: 'caller-made obligation' }],
      blockerResolutions: [{ id: 'rb-invented', status: 'fixed', evidence: 'Resolved an obligation the mill never recorded.' }],
    } as unknown as StageResult['artifacts'] })), /unrecognized id.*rb-invented/);
    const stored = await readStageResult(testDir, 'review');
    assert.deepEqual((stored?.artifacts as ReviewArtifacts).priorBlockers, priorBlockers);
  });

  it('validates and persists against the ledger when the result has no obligations attached yet', async () => {
    const ledger = [{ id: 'rb-ledger', description: 'blocker the mill recorded' }];
    await fs.writeFile(path.join(testDir, '.review-blocker-obligations.json'),
      JSON.stringify({ schemaVersion: 1, updatedAt: new Date().toISOString(), obligations: ledger }));

    await assert.rejects(writeStageResult(testDir, makeResult({ stage: 'review', artifacts: {
      type: 'review', priorBlockers: [],
      blockerResolutions: [{ id: 'rb-other', status: 'fixed', evidence: 'Resolved an id outside the ledger.' }],
    } as unknown as StageResult['artifacts'] })), /unrecognized id.*open obligation id\(s\): rb-ledger/);

    await writeStageResult(testDir, makeResult({ stage: 'review', artifacts: {
      type: 'review', blockerResolutions: [{ id: 'rb-ledger', status: 'fixed', evidence: 'Verified the ledger blocker is fixed.' }],
    } as unknown as StageResult['artifacts'] }));
    const stored = await readStageResult(testDir, 'review');
    assert.deepEqual((stored?.artifacts as ReviewArtifacts).priorBlockers, ledger);
  });

  it('accepts the mill replacing obligations from the ledger and drops the resolution of the obligation it removed', async () => {
    const resolved = { id: 'rb-old', status: 'fixed', evidence: 'Verified the old blocker is fixed.' };
    await writeStageResult(testDir, makeResult({ stage: 'review', artifacts: {
      type: 'review', priorBlockers: [{ id: 'rb-old', description: 'old blocker' }], blockerResolutions: [resolved],
    } as unknown as StageResult['artifacts'] }));
    const ledger = [{ id: 'rb-new', description: 'blocker from the latest refusal' }];
    await fs.writeFile(path.join(testDir, '.review-blocker-obligations.json'),
      JSON.stringify({ schemaVersion: 1, updatedAt: new Date().toISOString(), obligations: ledger }));

    const stored = await readStageResult(testDir, 'review');
    await writeStageResult(testDir, { ...stored!, artifacts: { ...(stored!.artifacts as ReviewArtifacts), priorBlockers: ledger } as StageResult['artifacts'] });
    const updated = await readStageResult(testDir, 'review');
    assert.deepEqual((updated?.artifacts as ReviewArtifacts).priorBlockers, ledger);
    assert.deepEqual((updated?.artifacts as ReviewArtifacts).blockerResolutions, []);
  });

  it('drops a stored resolution whose id is reused by a changed obligation, so the ready gate refuses it', async () => {
    const stale = { id: 'rb-reused', status: 'fixed', evidence: 'Verified the old blocker is fixed.' };
    const kept = { id: 'rb-same', status: 'disputed', evidence: 'The unchanged blocker was never valid.' };
    const same = { id: 'rb-same', description: 'unchanged blocker' };
    await writeStageResult(testDir, makeResult({ stage: 'review', artifacts: {
      type: 'review', exitCode: 0, verdict: 'ready', iterations: 1, blockerCount: 0,
      priorBlockers: [{ id: 'rb-reused', description: 'old blocker' }, same], blockerResolutions: [stale, kept],
    } as unknown as StageResult['artifacts'] }));
    const ledger = [{ id: 'rb-reused', description: 'a different blocker from the latest refusal' }, same];
    await fs.writeFile(path.join(testDir, '.review-blocker-obligations.json'),
      JSON.stringify({ schemaVersion: 1, updatedAt: new Date().toISOString(), obligations: ledger }));

    const stored = await readStageResult(testDir, 'review');
    await writeStageResult(testDir, stored!);
    const updated = await readStageResult(testDir, 'review');
    assert.deepEqual((updated?.artifacts as ReviewArtifacts).priorBlockers, ledger);
    assert.deepEqual((updated?.artifacts as ReviewArtifacts).blockerResolutions, [kept]);
    assert.equal(reviewOutcomePassesReadyGate(extractReviewOutcome(updated)), false);

    await updateStageResult(testDir, 'review', { artifacts: { ...(updated!.artifacts as ReviewArtifacts),
      blockerResolutions: [kept, { id: 'rb-reused', status: 'fixed', evidence: 'Verified the new blocker is fixed.' }] } as StageResult['artifacts'] });
    assert.equal(reviewOutcomePassesReadyGate(extractReviewOutcome(await readStageResult(testDir, 'review'))), true);
  });

  it('rejects an unknown entry included alongside a valid partial account', async () => {
    const result = makeResult({ stage: 'review', artifacts: { type: 'review', priorBlockers: [
      { id: 'rb-first', description: 'first blocker' },
      { id: 'rb-second', description: 'second blocker' },
    ], blockerResolutions: [
      { id: 'rb-first', status: 'fixed', evidence: 'Verified the first blocker is fixed.' },
      { id: 'rb-typo', status: 'fixed', evidence: 'This id does not identify an obligation.' },
    ] } as unknown as StageResult['artifacts'] });
    await assert.rejects(writeStageResult(testDir, result), /unrecognized id/);
  });

  it('does not revalidate a stored resolution on an unrelated update', async () => {
    const priorBlockers = [{ id: 'rb-stored', description: 'previous blocker' }];
    await writeStageResult(testDir, makeResult({ stage: 'review', artifacts: {
      type: 'review', priorBlockers,
    } as unknown as StageResult['artifacts'] }));
    const path = getResultFilePath(testDir, 'review');
    const stored = JSON.parse(await fs.readFile(path, 'utf8')) as StageResult;
    (stored.artifacts as ReviewArtifacts).blockerResolutions = [{
      obligationId: 'rb-stored', resolution: 'fixed', evidence: 'historical malformed resolution',
    }] as never;
    await fs.writeFile(path, JSON.stringify(stored));

    await updateStageResult(testDir, 'review', { notes: 'monitor status update' });
    const updated = await readStageResult(testDir, 'review');
    assert.equal(updated?.notes, 'monitor status update');
    assert.deepEqual((updated?.artifacts as ReviewArtifacts).priorBlockers, priorBlockers);
  });

  it('round-trips native agent and model fields', async () => {
    const result = makeResult({
      agent: 'native',
      model: 'pi-standard-20260101',
    });
    await writeStageResult(testDir, result);

    const read = await readStageResult(testDir, 'planning');
    assert.equal(read?.agent, 'native');
    assert.equal(read?.model, 'pi-standard-20260101');
  });

  it('round-trips cleanup fields', async () => {
    const result = makeResult({
      stage: 'coding',
      finalTreeState: 'dirty-unrecoverable',
      cleanupDecision: 'left-in-place',
      cleanupReport: {
        reason: 'aborted',
        terminatedCommands: [],
        partialMutations: [{ tool: 'write_artifact', status: 'completed', path: 'features/demo/out.txt' }],
        finalTreeState: 'dirty-unrecoverable',
        cleanupDecision: 'left-in-place',
        runTouchedPaths: ['features/demo/out.txt'],
        rollbackResults: [],
        notes: ['reported'],
      },
    });
    await writeStageResult(testDir, result);

    const read = await readStageResult(testDir, 'coding');
    assert.equal(read?.finalTreeState, 'dirty-unrecoverable');
    assert.equal(read?.cleanupDecision, 'left-in-place');
    assert.equal(read?.cleanupReport?.reason, 'aborted');
  });

  it('overwrites existing file completely', async () => {
    const first = makeResult({ notes: 'first' });
    await writeStageResult(testDir, first);

    const second = makeResult({ notes: 'second', status: 'completed', finishedAt: '2026-04-09T11:00:00Z' });
    await writeStageResult(testDir, second);

    const read = await readStageResult(testDir, 'planning');
    assert.equal(read?.notes, 'second');
    assert.equal(read?.status, 'completed');
  });

  it('creates feature directory if missing', async () => {
    const nestedDir = path.join(testDir, 'sub', 'dir');
    await writeStageResult(nestedDir, makeResult());

    const read = await readStageResult(nestedDir, 'planning');
    assert.equal(read?.status, 'running');
  });

  it('writes valid JSON through the shared state mutation seam', async () => {
    await writeStageResult(testDir, makeResult());
    const raw = await fs.readFile(getResultFilePath(testDir, 'planning'), 'utf-8');
    assert.equal(JSON.parse(raw).stage, 'planning');
  });

  it('cleans up temp file after atomic write', async () => {
    await writeStageResult(testDir, makeResult());
    const files = await fs.readdir(testDir);
    const tmpFiles = files.filter(f => f.startsWith('.tmp-'));
    assert.equal(tmpFiles.length, 0, 'No temp files should remain');
  });

  it('stage-result-cli write preserves history after write-with-history', async () => {
    const failed = makeResult({
      stage: 'coding',
      status: 'failed',
      finishedAt: '2026-04-09T11:00:00Z',
      notes: 'invalid artifact',
    });
    await writeStageResult(testDir, failed);

    execFileSync(process.execPath, ['tools/stage-result-cli.ts', 'write-with-history', testDir, 'coding', 'running', '--agent', 'native', '--model', 'glm-5.2'], {
      cwd: process.cwd(),
      encoding: 'utf-8',
    });
    const relaunched = await readStageResult(testDir, 'coding');
    assert.notEqual(relaunched?.startedAt, failed.startedAt, 'relaunch stamps a new launch identity');
    execFileSync(process.execPath, ['tools/stage-result-cli.ts', 'write', testDir, 'coding', 'completed', '--agent', 'native', '--model', 'glm-5.2'], {
      cwd: process.cwd(),
      encoding: 'utf-8',
    });

    const read = await readStageResult(testDir, 'coding');
    assert.equal(read?.status, 'completed');
    assert.equal(read?.startedAt, relaunched?.startedAt, 'completion preserves the new launch identity');
    assert.equal(read?.history?.length, 1);
    assert.equal(read?.history?.[0].status, 'failed');
  });

  it('stage-result-cli separates intended and executed model evidence', async () => {
    execFileSync(process.execPath, [
      'tools/stage-result-cli.ts',
      'write',
      testDir,
      'coding',
      'completed',
      '--agent',
      'claude',
      '--model',
      'claude-opus-4-7',
    ], {
      cwd: process.cwd(),
      encoding: 'utf-8',
    });

    const shellOnly = await readStageResult(testDir, 'coding');
    assert.equal(shellOnly?.intendedModel, 'claude-opus-4-7');
    assert.equal(shellOnly?.executedModel, null);
    assert.equal(shellOnly?.modelAttributionEligible, false);
    assert.equal(shellOnly?.modelAttributionIneligibleReason, 'missing_execution_evidence');

    execFileSync(process.execPath, [
      'tools/stage-result-cli.ts',
      'write-with-history',
      testDir,
      'coding',
      'running',
      '--agent',
      'native',
      '--model',
      'glm-5.3',
      '--intended-model',
      'glm-5.3',
      '--executed-model',
      'glm-5.3',
      '--execution-evidence-status',
      'direct',
      '--execution-evidence-source',
      'native-runtime',
    ], {
      cwd: process.cwd(),
      encoding: 'utf-8',
    });
    execFileSync(process.execPath, [
      'tools/stage-result-cli.ts',
      'write',
      testDir,
      'coding',
      'completed',
      '--agent',
      'native',
      '--model',
      'glm-5.3',
    ], {
      cwd: process.cwd(),
      encoding: 'utf-8',
    });

    const nativeCompleted = await readStageResult(testDir, 'coding');
    assert.equal(nativeCompleted?.intendedModel, 'glm-5.3');
    assert.equal(nativeCompleted?.executedModel, 'glm-5.3');
    assert.equal(nativeCompleted?.executionEvidence?.source, 'native-runtime');
    assert.equal(nativeCompleted?.modelAttributionEligible, true);

    execFileSync(process.execPath, [
      'tools/stage-result-cli.ts',
      'write',
      testDir,
      'coding',
      'completed',
      '--agent',
      'claude',
      '--model',
      'claude-haiku-4-5',
      '--intended-model',
      'claude-haiku-4-5',
      '--executed-model',
      'claude-sonnet-5',
      '--execution-evidence-status',
      'direct',
      '--execution-evidence-source',
      'claude-session',
    ], {
      cwd: process.cwd(),
      encoding: 'utf-8',
    });

    const fallback = await readStageResult(testDir, 'coding');
    assert.equal(fallback?.executedModel, 'claude-sonnet-5');
    assert.equal(fallback?.executionEvidence?.source, 'claude-session');
    assert.equal(fallback?.modelAttributionEligible, false);
    assert.equal(fallback?.modelAttributionIneligibleReason, 'runtime_fallback');
  });

  it('stage-result-cli preserves the launcher evidence timestamp on the native resolver fast path', async () => {
    // The CLI derives its worktree as featureDir/../.., so use a temporary
    // Git worktree with a real native ownership row to exercise the resolver
    // rather than merely the pure stage-result merge helper.
    const featureDir = path.join(testDir, 'features', 'native-evidence');
    await fs.mkdir(featureDir, { recursive: true });
    execFileSync('git', ['init', '-b', 'native-evidence'], { cwd: testDir, stdio: 'ignore' });
    appendOwnershipRow(featureDir, {
      sessionRef: 'native-session',
      harness: 'native',
      kind: 'planning',
      model: 'moonshotai/kimi-k2-thinking',
      // This must predate the provider evidence so the resolver returns the
      // existing launcher record instead of scanning a fresh launch.
      launchedAt: '2026-10-30T16:00:00.000Z',
    });
    await writeStageResult(featureDir, makeResult({
      status: 'awaiting_user',
      agent: 'native-openrouter',
      model: 'moonshotai/kimi-k2-thinking',
      executedModel: 'moonshotai/kimi-k2-thinking',
      executionEvidence: {
        status: 'direct',
        source: 'provider-response',
        identityVerdict: 'match',
        recordedAt: '2026-10-30T16:07:16.000Z',
      },
      modelAttributionEligible: false,
      modelAttributionIneligibleReason: 'stage_not_completed',
    }));

    execFileSync(process.execPath, [
      'tools/stage-result-cli.ts',
      'update',
      featureDir,
      'planning',
      '--status',
      'completed',
      '--notes',
      'Plan approved by user',
    ], { cwd: process.cwd(), encoding: 'utf-8' });

    const result = await readStageResult(featureDir, 'planning');
    assert.equal(result?.executionEvidence?.recordedAt, '2026-10-30T16:07:16.000Z');
    assert.equal(result?.executionEvidence?.source, 'provider-response');
    assert.equal(result?.executedModel, 'moonshotai/kimi-k2-thinking');
    assert.equal(result?.modelAttributionEligible, true);
  });
});

// ────────────────────────────────────────────────────────────────
// readStageResult error cases
// ────────────────────────────────────────────────────────────────

describe('readStageResult error handling', () => {
  beforeEach(async () => { testDir = await createTestDir(); });
  afterEach(async () => { await fs.rm(testDir, { recursive: true, force: true }); });

  it('returns null for missing file', async () => {
    const result = await readStageResult(testDir, 'coding');
    assert.equal(result, null);
  });

  it('returns null for empty file', async () => {
    await fs.writeFile(path.join(testDir, '.coding-result.json'), '');
    const result = await readStageResult(testDir, 'coding');
    assert.equal(result, null);
  });

  it('returns null for malformed JSON', async () => {
    await fs.writeFile(path.join(testDir, '.coding-result.json'), '{broken json');
    const result = await readStageResult(testDir, 'coding');
    assert.equal(result, null);
  });

  it('returns null when stage field mismatches filename', async () => {
    const result = makeResult({ stage: 'review' });
    await fs.writeFile(
      path.join(testDir, '.coding-result.json'),
      JSON.stringify(result),
    );
    const read = await readStageResult(testDir, 'coding');
    assert.equal(read, null);
  });

  it('returns null when status field is missing', async () => {
    await fs.writeFile(
      path.join(testDir, '.coding-result.json'),
      JSON.stringify({ stage: 'coding', startedAt: '2026-01-01T00:00:00Z' }),
    );
    const read = await readStageResult(testDir, 'coding');
    assert.equal(read, null);
  });

  it('returns null for nonexistent directory', async () => {
    const result = await readStageResult('/nonexistent/path', 'planning');
    assert.equal(result, null);
  });
});

// ────────────────────────────────────────────────────────────────
// readAllStageResults
// ────────────────────────────────────────────────────────────────

describe('readAllStageResults', () => {
  beforeEach(async () => { testDir = await createTestDir(); });
  afterEach(async () => { await fs.rm(testDir, { recursive: true, force: true }); });

  it('returns empty map when no files exist', async () => {
    const results = await readAllStageResults(testDir);
    assert.deepEqual(results, {});
  });

  it('reads multiple stage files', async () => {
    await writeStageResult(testDir, makeResult({ stage: 'planning', status: 'completed' }));
    await writeStageResult(testDir, makeResult({ stage: 'coding', status: 'running' }));

    const results = await readAllStageResults(testDir);
    assert.equal(results.planning?.status, 'completed');
    assert.equal(results.coding?.status, 'running');
    assert.equal(results.review, undefined);
    assert.equal(results.ready, undefined);
  });

  it('skips invalid files', async () => {
    await writeStageResult(testDir, makeResult({ stage: 'planning', status: 'completed' }));
    await fs.writeFile(path.join(testDir, '.coding-result.json'), 'not json');

    const results = await readAllStageResults(testDir);
    assert.equal(results.planning?.status, 'completed');
    assert.equal(results.coding, undefined);
  });
});

// ────────────────────────────────────────────────────────────────
// updateStageResult
// ────────────────────────────────────────────────────────────────

describe('updateStageResult', () => {
  beforeEach(async () => { testDir = await createTestDir(); });
  afterEach(async () => { await fs.rm(testDir, { recursive: true, force: true }); });

  it('merges patch into existing result', async () => {
    await writeStageResult(testDir, makeResult({
      stage: 'review',
      status: 'running',
      startedAt: '2026-04-09T10:00:00Z',
      agent: 'claude',
      model: 'opus-4-6',
    }));

    await updateStageResult(testDir, 'review', {
      status: 'completed',
      finishedAt: '2026-04-09T10:30:00Z',
      artifacts: { type: 'review', findingsCount: 2 },
    });

    const read = await readStageResult(testDir, 'review');
    assert.equal(read?.status, 'completed');
    assert.equal(read?.startedAt, '2026-04-09T10:00:00Z'); // preserved
    assert.equal(read?.finishedAt, '2026-04-09T10:30:00Z');
    assert.equal(read?.agent, 'claude'); // preserved
    assert.deepEqual(read?.artifacts, { type: 'review', findingsCount: 2 });
  });

  it('creates new file when none exists', async () => {
    await updateStageResult(testDir, 'coding', {
      status: 'running',
      agent: 'codex',
      model: 'gpt-5',
    });

    const read = await readStageResult(testDir, 'coding');
    assert.equal(read?.status, 'running');
    assert.equal(read?.stage, 'coding');
    assert.equal(read?.agent, 'codex');
    assert.ok(read?.startedAt); // auto-set
  });

  it('preserves startedAt from existing result', async () => {
    const originalStart = '2026-04-09T08:00:00Z';
    await writeStageResult(testDir, makeResult({
      stage: 'coding',
      startedAt: originalStart,
    }));

    await updateStageResult(testDir, 'coding', { status: 'completed' });

    const read = await readStageResult(testDir, 'coding');
    assert.equal(read?.startedAt, originalStart);
  });

  it('allows explicit startedAt override in patch', async () => {
    await writeStageResult(testDir, makeResult({
      stage: 'coding',
      startedAt: '2026-04-09T08:00:00Z',
    }));

    const override = '2026-04-09T09:00:00Z';
    await updateStageResult(testDir, 'coding', { startedAt: override });

    const read = await readStageResult(testDir, 'coding');
    assert.equal(read?.startedAt, override);
  });

  it('enforces stage from argument, not patch', async () => {
    await updateStageResult(testDir, 'ready', {
      stage: 'planning' as any, // try to override
      status: 'running',
    });

    const read = await readStageResult(testDir, 'ready');
    assert.equal(read?.stage, 'ready');
  });

  it('sets null failureReason explicitly', async () => {
    await updateStageResult(testDir, 'coding', {
      status: 'running',
      failureReason: null,
    });

    const read = await readStageResult(testDir, 'coding');
    assert.equal(read?.failureReason, null);
  });

  it('updates stage with native agent and model', async () => {
    await writeStageResult(testDir, makeResult({
      stage: 'coding',
      status: 'running',
      agent: 'claude',
      model: 'opus-4-6',
    }));

    await updateStageResult(testDir, 'coding', {
      status: 'completed',
      agent: 'native',
      model: 'pi-reasoning-20260201',
    });

    const read = await readStageResult(testDir, 'coding');
    assert.equal(read?.status, 'completed');
    assert.equal(read?.agent, 'native');
    assert.equal(read?.model, 'pi-reasoning-20260201');
  });
});

// ────────────────────────────────────────────────────────────────
// writeStageResultWithHistory
// ────────────────────────────────────────────────────────────────

describe('writeStageResultWithHistory', () => {
  beforeEach(async () => { testDir = await createTestDir(); });
  afterEach(async () => { await fs.rm(testDir, { recursive: true, force: true }); });

  it('archives a failed current result and writes running top-level state', async () => {
    await writeStageResult(testDir, makeResult({
      stage: 'coding',
      status: 'failed',
      finishedAt: '2026-04-09T11:00:00Z',
      agent: 'native-openrouter',
      model: 'kimi-k2.7-code',
      notes: 'provider error',
    }));

    await writeStageResultWithHistory(testDir, 'coding', {
      status: 'running',
      agent: 'native-openrouter',
      model: 'kimi-k2.7-code',
      notes: 'recovered',
    });

    const read = await readStageResult(testDir, 'coding');
    assert.equal(read?.status, 'running');
    assert.equal(read?.finishedAt, null);
    assert.equal(read?.history?.length, 1);
    assert.equal(read?.history?.[0]?.status, 'failed');
    assert.equal(read?.history?.[0]?.model, 'kimi-k2.7-code');
  });

  it('archives an aborted result and appends to existing history', async () => {
    await writeStageResult(testDir, {
      ...makeResult({
        stage: 'review',
        status: 'aborted',
        finishedAt: '2026-04-09T11:00:00Z',
        agent: 'claude',
        model: 'claude-sonnet-5',
        notes: 'stopped',
      }),
      history: [{
        status: 'failed',
        agent: 'claude',
        model: 'claude-sonnet-5',
        startedAt: '2026-04-09T08:00:00Z',
        finishedAt: '2026-04-09T09:00:00Z',
        notes: 'first failure',
      }],
    });

    await writeStageResultWithHistory(testDir, 'review', {
      status: 'running',
      agent: 'claude',
      model: 'claude-sonnet-5',
    });

    const read = await readStageResult(testDir, 'review');
    assert.equal(read?.status, 'running');
    assert.equal(read?.history?.length, 2);
    assert.equal(read?.history?.[0]?.notes, 'first failure');
    assert.equal(read?.history?.[1]?.status, 'aborted');
  });
});

// ────────────────────────────────────────────────────────────────
// Artifacts round-trip
// ────────────────────────────────────────────────────────────────

describe('artifacts round-trip', () => {
  beforeEach(async () => { testDir = await createTestDir(); });
  afterEach(async () => { await fs.rm(testDir, { recursive: true, force: true }); });

  it('round-trips PlanningArtifacts', async () => {
    const artifacts: PlanningArtifacts = {
      type: 'planning',
      planFile: 'plan.md',
      taskPacketFile: 'task-packet.md',
      bounds: {
        maxTurns: 40,
        maxToolCalls: 120,
        maxModelTimeMs: 1200000,
      },
      usage: {
        turnsCompleted: 12,
        toolCallsExecuted: 31,
        wallClockMs: 300000,
        totalInputTokens: 10000,
        totalOutputTokens: 2000,
        totalCostUsd: 0.25,
      },
      planArtifactValid: true,
      approvalReady: true,
      promptRef: {
        id: 'native-planning',
        version: 'sha256:abc',
      },
    };
    await writeStageResult(testDir, makeResult({ stage: 'planning', artifacts }));

    const read = await readStageResult(testDir, 'planning');
    assert.deepEqual(read?.artifacts, artifacts);
  });

  it('round-trips CodingArtifacts', async () => {
    const artifacts: CodingArtifacts = { type: 'coding', filesChanged: 5, linesAdded: 200, linesRemoved: 50, commitCount: 3 };
    await writeStageResult(testDir, makeResult({ stage: 'coding', artifacts }));

    const read = await readStageResult(testDir, 'coding');
    assert.deepEqual(read?.artifacts, artifacts);
  });

  it('round-trips ReviewArtifacts', async () => {
    const artifacts: ReviewArtifacts = {
      type: 'review',
      prNumber: 42,
      prUrl: 'https://github.com/org/repo/pull/42',
      findingsCount: 3,
      blockingIssues: 1,
      exitCode: 1,
      verdict: 'not_ready',
      iterations: 2,
      blockerCount: 1,
      warningCount: 2,
    };
    await writeStageResult(testDir, makeResult({ stage: 'review', artifacts }));

    const read = await readStageResult(testDir, 'review');
    assert.deepEqual(read?.artifacts, artifacts);
  });

  it('round-trips ReadyArtifacts', async () => {
    const artifacts: ReadyArtifacts = { type: 'ready', verdict: 'pass', checksRun: 4, checksPassed: 4, mergeConflict: 'CLEAN' };
    await writeStageResult(testDir, makeResult({ stage: 'ready', artifacts }));

    const read = await readStageResult(testDir, 'ready');
    assert.deepEqual(read?.artifacts, artifacts);
  });

  it('round-trips a Ready result parked at merge-needed (HOK-3453)', async () => {
    const artifacts: ReadyArtifacts = { type: 'ready', verdict: 'pass', prNumber: 304, queueState: 'merge-needed' };
    await writeStageResult(testDir, makeResult({ stage: 'ready', status: 'completed', artifacts }));

    const read = await readStageResult(testDir, 'ready');
    assert.equal(read?.artifacts?.type, 'ready');
    assert.equal((read?.artifacts as ReadyArtifacts).queueState, 'merge-needed');
  });

  it('rejects a Ready queueState outside the declared list (HOK-3453)', async () => {
    const artifacts = { type: 'ready', verdict: 'pass', queueState: 'merged' } as unknown as ReadyArtifacts;
    await assert.rejects(
      writeStageResult(testDir, makeResult({ stage: 'ready', status: 'completed', artifacts })),
      /Invalid stage result/,
    );
  });

  it('schema declares exactly the merge-queue vocabulary (HOK-3453)', async () => {
    const schemaPath = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'schemas', 'stage-result.schema.json');
    const schema = JSON.parse(await fs.readFile(schemaPath, 'utf-8'));
    assert.deepEqual(schema.properties.artifacts.properties.queueState.enum, [...MERGE_QUEUE_STATES]);
  });

  it('handles result without artifacts (backward compat)', async () => {
    // Write a result without artifacts (simulating old format)
    const result = makeResult();
    await fs.mkdir(testDir, { recursive: true });
    await fs.writeFile(
      path.join(testDir, '.planning-result.json'),
      JSON.stringify(result, null, 2),
    );

    const read = await readStageResult(testDir, 'planning');
    assert.equal(read?.artifacts, undefined);
    assert.equal(read?.status, 'running');
  });
});

// ────────────────────────────────────────────────────────────────
// review outcome helpers
// ────────────────────────────────────────────────────────────────

describe('review outcome helpers', () => {
  it('passes only with explicit final successful self-review evidence', () => {
    const result = makeResult({
      stage: 'review',
      status: 'completed',
      artifacts: {
        type: 'review',
        prNumber: 42,
        exitCode: 0,
        verdict: 'ready',
        iterations: 1,
        blockerCount: 0,
        warningCount: 1,
      },
    });

    assert.equal(reviewResultPassed(result), true);
    assert.deepEqual(extractReviewOutcome(result), {
      exitCode: 0,
      verdict: 'ready',
      iterations: 1,
      blockerCount: 0,
      warningCount: 1,
      dismissedBlockers: undefined,
      reviewToolError: undefined,
      failureCategory: undefined,
      diagnostics: undefined,
    });
  });

  it('fails closed when review evidence is missing or non-passing', () => {
    const cases: StageResult[] = [
      makeResult({ stage: 'review', status: 'completed' }),
      makeResult({ stage: 'review', status: 'completed', artifacts: { type: 'review', blockerCount: 0 } }),
      makeResult({ stage: 'review', status: 'completed', artifacts: { type: 'review', exitCode: 1, verdict: 'not_ready', iterations: 1, blockerCount: 0 } }),
      makeResult({ stage: 'review', status: 'completed', artifacts: { type: 'review', exitCode: 2, verdict: 'error', iterations: 1, blockerCount: 0 } }),
      makeResult({ stage: 'review', status: 'completed', artifacts: { type: 'review', exitCode: 0, verdict: 'ready', iterations: 1, blockerCount: 1 } }),
      makeResult({ stage: 'review', status: 'completed', artifacts: { type: 'review', exitCode: 0, verdict: 'ready', blockerCount: 0 } }),
    ];

    for (const testCase of cases) {
      assert.equal(reviewResultPassed(testCase), false);
    }
  });

  it('passes a completed not_ready artifact whose every blocker is validly dismissed (HOK-2932)', () => {
    const result = makeResult({
      stage: 'review',
      status: 'completed',
      artifacts: {
        type: 'review',
        prNumber: 1282,
        exitCode: 1,
        verdict: 'not_ready',
        iterations: 2,
        blockerCount: 1,
        warningCount: 0,
        dismissedBlockers: [
          {
            location: 'scope-guard',
            category: 'plan_compliance',
            description: 'Diff includes files from three already-merged PRs',
            justification: 'False positive: auto/integration is behind main; the PR diff is five in-scope files.',
            evidence: 'git log auto/integration..HEAD -- shared/lib/model-promotion.ts tools/promote-provisional-model.ts',
          },
        ],
      },
    });

    assert.equal(reviewResultPassed(result), true);
    const outcome = extractReviewOutcome(result);
    assert.equal(outcome?.blockerCount, 1);
    assert.equal(outcome?.dismissedBlockers?.length, 1);
    assert.equal(reviewEffectiveBlockerCount(outcome), 0);
  });

  it('keeps raw blockerCount while gating on the effective count', () => {
    const outcome = extractReviewOutcome(makeResult({
      stage: 'review',
      status: 'completed',
      artifacts: {
        type: 'review',
        exitCode: 1,
        verdict: 'not_ready',
        iterations: 1,
        blockerCount: 2,
        dismissedBlockers: [{ justification: 'disproved with a repro attempt' }],
      },
    }));
    assert.equal(outcome?.blockerCount, 2);
    assert.equal(reviewEffectiveBlockerCount(outcome), 1);
    assert.equal(reviewOutcomePassesReadyGate(outcome), false);
  });

  it('fails closed on invalid or mismatched dismissals', () => {
    const base = {
      stage: 'review' as const,
      status: 'completed' as const,
    };
    const cases: StageResult[] = [
      // Dismissal without justification is rejected.
      makeResult({ ...base, artifacts: { type: 'review', exitCode: 1, verdict: 'not_ready', iterations: 1, blockerCount: 1, dismissedBlockers: [{ description: 'x' }] } }),
      // Blank justification is rejected.
      makeResult({ ...base, artifacts: { type: 'review', exitCode: 1, verdict: 'not_ready', iterations: 1, blockerCount: 1, dismissedBlockers: [{ justification: '   ' }] } }),
      // One valid dismissal, one undismissed blocker remaining.
      makeResult({ ...base, artifacts: { type: 'review', exitCode: 1, verdict: 'not_ready', iterations: 1, blockerCount: 2, dismissedBlockers: [{ justification: 'valid' }] } }),
      // More dismissals than raw blockers is a count mismatch.
      makeResult({ ...base, artifacts: { type: 'review', exitCode: 1, verdict: 'not_ready', iterations: 1, blockerCount: 1, dismissedBlockers: [{ justification: 'a' }, { justification: 'b' }] } }),
      // Non-object entries never count.
      makeResult({ ...base, artifacts: { type: 'review', exitCode: 1, verdict: 'not_ready', iterations: 1, blockerCount: 1, dismissedBlockers: ['all fine'] } as never }),
      // Error verdicts never pass through dismissals.
      makeResult({ ...base, artifacts: { type: 'review', exitCode: 2, verdict: 'error', iterations: 1, blockerCount: 1, dismissedBlockers: [{ justification: 'valid' }] } }),
    ];

    for (const testCase of cases) {
      assert.equal(reviewResultPassed(testCase), false);
    }
  });

  it('validates dismissal justifications', () => {
    assert.equal(isValidBlockerDismissal({ justification: 'diff verified clean' }), true);
    assert.equal(isValidBlockerDismissal({ justification: '  ' }), false);
    assert.equal(isValidBlockerDismissal({}), false);
    assert.equal(isValidBlockerDismissal(undefined), false);
  });

  it('extracts nested native review artifacts during transition', () => {
    const result = makeResult({
      stage: 'review',
      status: 'completed',
      artifacts: {
        review: {
          exitCode: 0,
          verdict: 'ready',
          iterations: 2,
          blockingCount: 0,
          warningCount: 3,
        },
      } as StageResult['artifacts'],
    });

    assert.equal(reviewResultPassed(result), true);
    assert.deepEqual(extractReviewOutcome(result), {
      exitCode: 0,
      verdict: 'ready',
      iterations: 2,
      blockerCount: 0,
      warningCount: 3,
      dismissedBlockers: undefined,
      reviewToolError: undefined,
      failureCategory: undefined,
      diagnostics: undefined,
    });
  });

  it('extracts failureCategory from flat and nested review artifacts', () => {
    const flat = makeResult({
      stage: 'review',
      status: 'completed',
      artifacts: {
        type: 'review',
        exitCode: 0,
        verdict: 'not_ready',
        iterations: 1,
        blockerCount: 1,
        failureCategory: 'native-runtime-unavailable',
      },
    });
    assert.equal(extractReviewOutcome(flat)?.failureCategory, 'native-runtime-unavailable');
    assert.equal(isInfrastructureReviewFailure(flat), true);

    const nested = makeResult({
      stage: 'review',
      status: 'completed',
      artifacts: {
        review: {
          exitCode: 0,
          verdict: 'not_ready',
          iterations: 1,
          blockerCount: 1,
          failureCategory: 'native-review-prompt-missing',
        },
      } as StageResult['artifacts'],
    });
    assert.equal(extractReviewOutcome(nested)?.failureCategory, 'native-review-prompt-missing');
    assert.equal(isInfrastructureReviewFailure(nested), true);
  });

  it('classifies review-scope-unverifiable as retryable infrastructure in both artifact shapes', () => {
    const flat = makeResult({
      stage: 'review',
      status: 'completed',
      artifacts: {
        type: 'review',
        exitCode: 1,
        verdict: 'not_ready',
        iterations: 1,
        blockerCount: 1,
        failureCategory: 'review-scope-unverifiable',
      },
    });
    assert.equal(extractReviewOutcome(flat)?.failureCategory, 'review-scope-unverifiable');
    assert.equal(isInfrastructureReviewFailure(flat), true);

    const nested = makeResult({
      stage: 'review',
      status: 'completed',
      artifacts: {
        review: {
          exitCode: 1,
          verdict: 'not_ready',
          iterations: 1,
          blockerCount: 1,
          failureCategory: 'review-scope-unverifiable',
        },
      } as StageResult['artifacts'],
    });
    assert.equal(extractReviewOutcome(nested)?.failureCategory, 'review-scope-unverifiable');
    assert.equal(isInfrastructureReviewFailure(nested), true);
  });

  it('classifies review-scope-mismatch as retryable infrastructure (HOK-3166)', () => {
    assert.equal(isInfrastructureReviewFailure({ verdict: 'error', failureCategory: 'review-scope-mismatch' }), true);
    const flat = makeResult({
      stage: 'review',
      status: 'completed',
      artifacts: {
        type: 'review',
        exitCode: 1,
        verdict: 'error',
        iterations: 1,
        blockerCount: 0,
        failureCategory: 'review-scope-mismatch',
      },
    });
    assert.equal(isInfrastructureReviewFailure(flat), true);
  });

  it('classifies native-context-window-exceeded as retryable infrastructure regardless of verdict (HOK-2964 REQ-F1)', () => {
    const flat = makeResult({
      stage: 'review',
      status: 'completed',
      artifacts: {
        type: 'review',
        exitCode: 1,
        verdict: 'not_ready',
        iterations: 1,
        blockerCount: 1,
        failureCategory: NATIVE_CONTEXT_WINDOW_EXCEEDED_CATEGORY,
      },
    });
    assert.equal(extractReviewOutcome(flat)?.failureCategory, 'native-context-window-exceeded');
    assert.equal(isInfrastructureReviewFailure(flat), true);

    const nested = makeResult({
      stage: 'review',
      status: 'completed',
      artifacts: {
        review: {
          exitCode: 1,
          verdict: 'not_ready',
          iterations: 1,
          blockerCount: 1,
          failureCategory: NATIVE_CONTEXT_WINDOW_EXCEEDED_CATEGORY,
        },
      } as StageResult['artifacts'],
    });
    assert.equal(isInfrastructureReviewFailure(nested), true);
  });

  it('classifies provider-credit-exhausted as retryable infrastructure (HOK-2964 REQ-F5)', () => {
    const flat = makeResult({
      stage: 'review',
      status: 'completed',
      artifacts: {
        type: 'review',
        exitCode: 1,
        verdict: 'not_ready',
        iterations: 1,
        blockerCount: 1,
        failureCategory: PROVIDER_CREDIT_EXHAUSTED_CATEGORY,
      },
    });
    assert.equal(extractReviewOutcome(flat)?.failureCategory, 'provider-credit-exhausted');
    assert.equal(isInfrastructureReviewFailure(flat), true);
  });

  it('never classifies a genuine code-blocker not_ready as infrastructure (HOK-2964 REQ-F7)', () => {
    const flat = makeResult({
      stage: 'review',
      status: 'completed',
      artifacts: {
        type: 'review',
        exitCode: 1,
        verdict: 'not_ready',
        iterations: 1,
        blockerCount: 1,
      },
    });
    assert.equal(extractReviewOutcome(flat)?.failureCategory, undefined);
    assert.equal(isInfrastructureReviewFailure(flat), false);
  });

  it('classifies only retryable infrastructure review failures', () => {
    assert.equal(isInfrastructureReviewFailure({
      type: 'review',
      verdict: 'not_ready',
      failureCategory: 'native-runtime-unavailable',
    }), true);
    assert.equal(isInfrastructureReviewFailure({
      verdict: 'error',
      reviewToolError: 'spawnSync /bin/bash ETIMEDOUT',
    }), true);
    assert.equal(isInfrastructureReviewFailure({
      type: 'review',
      verdict: 'not_ready',
      failureCategory: 'review-scope-unverifiable',
    }), true);
    assert.equal(isInfrastructureReviewFailure({
      type: 'review',
      verdict: 'not_ready',
      blockerCount: 1,
    }), false);
    // HOK-3169: a malformed native-review response is now an infra failure.
    // The ready gate routes it through the bounded `review-infra-recovery`
    // bucket instead of refusing Ready terminally.
    assert.equal(isInfrastructureReviewFailure({
      type: 'review',
      verdict: 'error',
      failureCategory: 'native-review-malformed-response',
      reviewToolError: 'Native review returned malformed response: expected JSON',
    }), true);
    // HOK-3169: an empty review input is a typed infra failure, not a code
    // defect, and must flow through the same recovery path.
    assert.equal(isInfrastructureReviewFailure({
      type: 'review',
      verdict: 'error',
      failureCategory: 'review-scope-empty',
      reviewToolError: 'Native review input diff is empty; refusing to invoke the model.',
    }), true);
  });
});

// ────────────────────────────────────────────────────────────────
// failureReason round-trip
// ────────────────────────────────────────────────────────────────

describe('failureReason round-trip', () => {
  beforeEach(async () => { testDir = await createTestDir(); });
  afterEach(async () => { await fs.rm(testDir, { recursive: true, force: true }); });

  it('round-trips failureReason string', async () => {
    const result = makeResult({
      stage: 'coding',
      status: 'failed',
      failureReason: 'Tests failed: 3 assertions failed',
      finishedAt: '2026-04-09T11:00:00Z',
    });
    await writeStageResult(testDir, result);

    const read = await readStageResult(testDir, 'coding');
    assert.equal(read?.failureReason, 'Tests failed: 3 assertions failed');
  });

  it('round-trips null failureReason', async () => {
    const result = makeResult({ stage: 'coding', failureReason: null });
    await writeStageResult(testDir, result);

    const read = await readStageResult(testDir, 'coding');
    assert.equal(read?.failureReason, null);
  });

  it('handles result without failureReason (backward compat)', async () => {
    // Write without failureReason field at all
    const result = makeResult();
    await fs.mkdir(testDir, { recursive: true });
    await fs.writeFile(
      path.join(testDir, '.planning-result.json'),
      JSON.stringify(result, null, 2),
    );

    const read = await readStageResult(testDir, 'planning');
    assert.equal(read?.failureReason, undefined);
  });
});

// ────────────────────────────────────────────────────────────────
// Validation helpers
// ────────────────────────────────────────────────────────────────

describe('isValidStage', () => {
  it('accepts valid stages', () => {
    assert.ok(isValidStage('planning'));
    assert.ok(isValidStage('coding'));
    assert.ok(isValidStage('review'));
    assert.ok(isValidStage('ready'));
  });

  it('rejects invalid stages', () => {
    assert.ok(!isValidStage('routing'));
    assert.ok(!isValidStage(''));
    assert.ok(!isValidStage('PLANNING'));
  });
});

describe('isValidStatus', () => {
  it('accepts valid statuses', () => {
    assert.ok(isValidStatus('running'));
    assert.ok(isValidStatus('awaiting_user'));
    assert.ok(isValidStatus('completed'));
    assert.ok(isValidStatus('aborted'));
    assert.ok(isValidStatus('failed'));
  });

  it('rejects invalid statuses', () => {
    assert.ok(!isValidStatus('pending'));
    assert.ok(!isValidStatus(''));
    assert.ok(!isValidStatus('RUNNING'));
  });
});

// ────────────────────────────────────────────────────────────────
// Review iteration evidence helpers (HOK-2969, Arbiter P2.4f)
// ────────────────────────────────────────────────────────────────

function makeIteration(overrides: Partial<ReviewIterationRecord> = {}): ReviewIterationRecord {
  return {
    iteration: 1,
    recordedAt: '2026-04-09T10:00:00Z',
    verdict: 'not_ready',
    findings: [],
    ...overrides,
  };
}

describe('existingReviewIterations', () => {
  it('returns an empty array for artifacts with no prior iterations', () => {
    assert.deepEqual(existingReviewIterations(undefined), []);
    assert.deepEqual(existingReviewIterations({ type: 'review' }), []);
  });

  it('tolerates a malformed reviewIterations value rather than throwing', () => {
    assert.deepEqual(
      existingReviewIterations({ type: 'review', reviewIterations: 'not-an-array' } as unknown as ReviewArtifacts),
      [],
    );
  });

  it('returns the prior iteration list unchanged', () => {
    const prior = [makeIteration({ iteration: 1 }), makeIteration({ iteration: 2 })];
    assert.deepEqual(existingReviewIterations({ type: 'review', reviewIterations: prior }), prior);
  });
});

describe('nextReviewIterationNumber', () => {
  it('starts at 1 with no prior iterations', () => {
    assert.equal(nextReviewIterationNumber(undefined), 1);
  });

  it('increments from the highest recorded iteration', () => {
    const prior = [makeIteration({ iteration: 1 }), makeIteration({ iteration: 3 })];
    assert.equal(nextReviewIterationNumber({ type: 'review', reviewIterations: prior }), 4);
  });
});

describe('appendReviewIteration', () => {
  it('appends a new iteration without dropping prior ones', () => {
    const first = makeIteration({ iteration: 1, findings: [{
      location: 'a.ts:1', category: 'logic', severity: 'blocker', description: 'x', disposition: 'open',
    }] });
    const result = appendReviewIteration({ type: 'review', reviewIterations: [first] }, makeIteration({ iteration: 2 }));
    assert.equal(result.length, 2);
    assert.deepEqual(result[0], first);
    assert.equal(result[1].iteration, 2);
  });

  it('replaces a rerun of the same iteration number in place, preserving other iterations', () => {
    const first = makeIteration({ iteration: 1 });
    const second = makeIteration({ iteration: 2 });
    const rerunFirst = makeIteration({ iteration: 1, verdict: 'ready', findings: [{
      location: 'a.ts:1', category: 'logic', severity: 'blocker', description: 'x', disposition: 'fixed',
    }] });

    const result = appendReviewIteration({ type: 'review', reviewIterations: [first, second] }, rerunFirst);
    assert.equal(result.length, 2);
    const replaced = result.find((entry) => entry.iteration === 1);
    assert.equal(replaced?.verdict, 'ready');
    assert.equal(replaced?.findings[0]?.disposition, 'fixed');
    assert.ok(result.some((entry) => entry.iteration === 2));
  });

  it('starts a fresh iteration list when there is no prior artifact', () => {
    const result = appendReviewIteration(undefined, makeIteration({ iteration: 1 }));
    assert.deepEqual(result, [makeIteration({ iteration: 1 })]);
  });

  it('keeps iterations sorted by iteration number regardless of append order', () => {
    const result = appendReviewIteration(
      { type: 'review', reviewIterations: [makeIteration({ iteration: 3 })] },
      makeIteration({ iteration: 1 }),
    );
    assert.deepEqual(result.map((entry) => entry.iteration), [1, 3]);
  });
});

describe('tool-authoritative review iterations', () => {
  const head = 'a'.repeat(40);
  it('selects the newest tool iteration at the requested head', () => {
    const older = { ...makeIteration({ iteration: 1, verdict: 'ready' }), source: 'tool' as const, headSha: head };
    const latest = { ...makeIteration({ iteration: 3, verdict: 'not_ready' }), source: 'tool' as const, headSha: head };
    const otherHead = { ...makeIteration({ iteration: 4, verdict: 'error' }), source: 'tool' as const, headSha: 'b'.repeat(40) };
    const untagged = { ...makeIteration({ iteration: 5, verdict: 'error' }), headSha: head };
    assert.equal(latestToolIterationAtHead({ type: 'review', reviewIterations: [older, latest, otherHead, untagged] }, head), latest);
  });

  it('does not select a prior attempt tool verdict at the same head', () => {
    const currentAttempt = { task_id: 'HOK-1', run_id: 'run-2', stage_attempt_id: 'review-2' };
    const prior = { ...makeIteration({ iteration: 4, verdict: 'not_ready' }), source: 'tool' as const, headSha: head,
      attemptRef: { task_id: 'HOK-1', run_id: 'run-1', stage_attempt_id: 'review-1' } };
    const current = { ...makeIteration({ iteration: 1, verdict: 'ready' }), source: 'tool' as const, headSha: head,
      attemptRef: currentAttempt };
    assert.equal(latestToolIterationAtHead({ type: 'review', reviewIterations: [prior, current] }, head, currentAttempt), current);
    assert.equal(latestToolIterationAtHead({ type: 'review', reviewIterations: [prior] }, head, currentAttempt), null);
    assert.equal(extractReviewOutcome(makeResult({ attemptRef: currentAttempt, artifacts: {
      type: 'review', reviewHeadSha: head, reviewIterations: [prior],
    } as ReviewArtifacts }), head), null);
  });

  it('prefers newest tool iteration at requested head over agent fields', () => {
    const toolEntry = { ...makeIteration({ iteration: 2, verdict: 'not_ready', findings: [{
      location: 'src/a.ts:4', category: 'logic', severity: 'blocker' as const, description: 'real blocker', disposition: 'open' as const,
    }] }), source: 'tool' as const, headSha: head };
    const result = makeResult({ artifacts: {
      type: 'review', exitCode: 2, verdict: 'error', blockerCount: 0,
      reviewIterations: [toolEntry],
    } as ReviewArtifacts });
    assert.deepEqual(extractReviewOutcome(result, head), {
      exitCode: 1, verdict: 'not_ready', iterations: 2, blockerCount: 1,
      dismissedBlockers: [],
    });
    assert.equal(extractReviewOutcome(result), null, 'tool evidence requires the caller-supplied current head');
    assert.equal(reviewResultPassed({ ...result, status: 'completed' }), false);
    assert.equal(reviewOutcomePassesReadyGate(extractReviewOutcome(result, head)), false);
    assert.equal(isInfrastructureReviewFailure(extractReviewOutcome(result, head)), false);
  });

  it('keeps dismissed tool blockers in the raw count so the shared gate can pass them', () => {
    const toolEntry = { ...makeIteration({ iteration: 1, verdict: 'not_ready', findings: [{
      location: 'src/a.ts:4', category: 'logic', severity: 'blocker' as const, description: 'validly dismissed finding',
      disposition: 'dismissed' as const, dismissalJustification: 'Verified unreachable.',
    }] }), source: 'tool' as const, headSha: head };
    const result = makeResult({ status: 'completed', artifacts: {
      type: 'review', reviewIterations: [toolEntry],
    } as ReviewArtifacts });
    const outcome = extractReviewOutcome(result, head);
    assert.equal(outcome?.blockerCount, 1);
    assert.equal(outcome?.dismissedBlockers?.length, 1);
    assert.equal(reviewOutcomePassesReadyGate(outcome), true);
  });

  it('does not accept copied substantive verdicts without a tool iteration at the selected head', () => {
    for (const verdict of ['ready', 'not_ready'] as const) {
      const result = makeResult({ artifacts: {
        type: 'review', reviewHeadSha: head, exitCode: verdict === 'ready' ? 0 : 1,
        verdict, iterations: 1, blockerCount: verdict === 'ready' ? 0 : 1,
        reviewIterations: [],
      } as ReviewArtifacts });
      assert.equal(extractReviewOutcome(result, head), null);
      assert.equal(reviewOutcomePassesReadyGate(extractReviewOutcome(result, head)), false);
    }
  });

  it('does not use copied legacy verdicts for a supplied head when iterations are absent', () => {
    const result = makeResult({ artifacts: {
      type: 'review', reviewHeadSha: head, exitCode: 0, verdict: 'ready', iterations: 1, blockerCount: 0,
    } as ReviewArtifacts });
    assert.equal(extractReviewOutcome(result, head), null);
    assert.equal(reviewOutcomePassesReadyGate(extractReviewOutcome(result, head)), false);
    assert.equal(extractReviewOutcome(result)?.verdict, 'ready', 'headless legacy reads retain compatibility');
  });

  it('accepts only a head-stamped, bound attempt error as the infrastructure fallback', () => {
    const current = makeResult({
      stage: 'review', status: 'completed',
      attemptRef: { task_id: 'HOK-1', run_id: 'run-1', stage_attempt_id: 'review-1' },
      artifacts: { type: 'review', reviewHeadSha: head, exitCode: 2, verdict: 'error', iterations: 1, blockerCount: 0 },
    });
    assert.equal(extractReviewOutcome(current, head)?.verdict, 'error');
    const stale = { ...current, artifacts: { ...(current.artifacts as ReviewArtifacts), reviewHeadSha: 'b'.repeat(40) } };
    assert.equal(extractReviewOutcome(stale, head), null);
    assert.equal(extractReviewOutcome({ ...current, attemptRef: undefined }, head), null);
  });

  it('validates tool iteration head and verdict', () => {
    assert.throws(() => appendToolReviewIteration(undefined, makeIteration({ headSha: 'abc' })), /40-character headSha/);
    assert.throws(() => appendToolReviewIteration(undefined, makeIteration({ headSha: head, verdict: undefined })), /valid verdict/);
  });

  it('preserves a tool iteration when an agent update sends an empty list', async () => {
    const dir = await createTestDir();
    try {
      const toolEntry = { ...makeIteration({ iteration: 1, verdict: 'not_ready' }), source: 'tool' as const, headSha: head };
      await writeStageResult(dir, makeResult({ stage: 'review', status: 'running', artifacts: {
        type: 'review', reviewHeadSha: head, reviewIterations: [toolEntry],
      } as ReviewArtifacts }));
      await updateStageResult(dir, 'review', { artifacts: { type: 'review', reviewIterations: [] } as ReviewArtifacts });
      const stored = await readStageResult({ featureDir: dir, stage: 'review' });
      assert.deepEqual((stored?.artifacts as ReviewArtifacts).reviewIterations, [toolEntry]);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('preserves a tool iteration when an agent writes a replacement result', async () => {
    const dir = await createTestDir();
    try {
      const toolEntry = { ...makeIteration({ iteration: 1, verdict: 'not_ready' }), source: 'tool' as const, headSha: head };
      await writeStageResult(dir, makeResult({ stage: 'review', status: 'running', artifacts: {
        type: 'review', reviewHeadSha: head, reviewIterations: [toolEntry],
      } as ReviewArtifacts }));
      await writeStageResult(dir, makeResult({ stage: 'review', status: 'completed', artifacts: {
        type: 'review', exitCode: 2, verdict: 'error', blockerCount: 0, reviewIterations: [],
      } as ReviewArtifacts }));
      const stored = await readStageResult({ featureDir: dir, stage: 'review' });
      assert.deepEqual((stored?.artifacts as ReviewArtifacts).reviewIterations, [toolEntry]);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('serializes tool appends with a no-poll agent completion and gives each iteration a unique id', async () => {
    const dir = await createTestDir();
    const attemptRef = { task_id: 'HOK-1', run_id: 'run-1', stage_attempt_id: 'review-1' };
    try {
      await writeStageResult(dir, makeResult({ stage: 'review', status: 'running', attemptRef, artifacts: { type: 'review' } }));
      const blocker = makeIteration({ iteration: 1, verdict: 'not_ready', findings: [{
        location: 'src/blocker.ts:8', category: 'correctness', severity: 'blocker', description: 'Tool found the blocker', disposition: 'open',
      }] });
      await Promise.all([
        appendToolReviewIterationToFeatureDir(dir, { ...blocker, headSha: head }, attemptRef),
        updateStageResult(dir, 'review', { status: 'completed', attemptRef, artifacts: {
          type: 'review', exitCode: 2, verdict: 'error', iterations: 1, blockerCount: 0, reviewHeadSha: head,
        } as ReviewArtifacts }),
      ]);
      const afterNoPoll = await readStageResult({ featureDir: dir, stage: 'review' });
      assert.equal(extractReviewOutcome(afterNoPoll, head)?.verdict, 'not_ready');
      assert.equal(extractReviewOutcome(afterNoPoll, head)?.blockerCount, 1);
      assert.deepEqual((afterNoPoll?.artifacts as ReviewArtifacts).reviewIterations?.[0].attemptRef, attemptRef);

      await appendToolReviewIterationToFeatureDir(dir, { ...makeIteration({ iteration: 1 }), headSha: head }, attemptRef);
      const stored = await readStageResult({ featureDir: dir, stage: 'review' });
      const iterations = (stored?.artifacts as ReviewArtifacts).reviewIterations ?? [];
      assert.equal(iterations.length, 2);
      assert.equal(new Set(iterations.map((entry) => entry.iterationId)).size, 2);
      assert.deepEqual(iterations.map((entry) => entry.iteration), [1, 2]);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe('executionEvidence.piRuntimeVersions (HOK-3164)', () => {
  beforeEach(async () => { testDir = await createTestDir(); });
  afterEach(async () => { await fs.rm(testDir, { recursive: true, force: true }); });

  const versions = { 'pi-agent-core': '1.0.2', 'pi-ai': '1.0.2' };

  it('round-trips through updateStageResult for provider-response evidence', async () => {
    await updateStageResult(testDir, 'coding', {
      status: 'completed',
      agent: 'native',
      model: 'm',
      executedModel: 'm',
      executionEvidence: {
        status: 'direct',
        source: 'provider-response',
        identityVerdict: 'match',
        piRuntimeVersions: versions,
      },
    });

    const read = await readStageResult(testDir, 'coding');
    assert.deepEqual(read?.executionEvidence?.piRuntimeVersions, versions);
  });

  it('round-trips through updateStageResult for native-runtime fallback evidence', async () => {
    await updateStageResult(testDir, 'planning', {
      status: 'awaiting_user',
      agent: 'native',
      model: 'm',
      executedModel: 'm',
      executionEvidence: { status: 'direct', source: 'native-runtime', piRuntimeVersions: versions },
    });

    const read = await readStageResult(testDir, 'planning');
    assert.deepEqual(read?.executionEvidence?.piRuntimeVersions, versions);
  });

  it('stage-result CLI truth fields preserve the native Pi stamp for a still-running stage', () => {
    const existing = makeResult({
      stage: 'coding',
      status: 'running',
      model: 'm',
      executedModel: 'm',
      executionEvidence: { status: 'direct', source: 'native-runtime', piRuntimeVersions: versions },
    });

    const fields = executionTruthFields({ status: 'completed', flags: {}, existing, now: '2026-10-06T00:00:00Z' });
    assert.deepEqual(fields.executionEvidence?.piRuntimeVersions, versions);
  });

  it('stage-result CLI truth fields drop the Pi stamp when an explicit executed model replaces it', () => {
    const existing = makeResult({
      stage: 'coding',
      status: 'running',
      model: 'm',
      executedModel: 'm',
      executionEvidence: { status: 'direct', source: 'native-runtime', piRuntimeVersions: versions },
    });

    const fields = executionTruthFields({
      status: 'completed',
      flags: { 'executed-model': 'claude-opus-4-7' },
      existing,
      now: '2026-10-06T00:00:00Z',
    });
    assert.equal(fields.executionEvidence?.piRuntimeVersions, undefined);
  });
});

// ────────────────────────────────────────────────────────────────
// HOK-3369: merge rule and registry equivalence
// ────────────────────────────────────────────────────────────────

describe('executionTruthFields merge rule (HOK-3369)', () => {
  function priorDirect(status: StageResult['status'] = 'awaiting_user'): StageResult {
    return makeResult({
      stage: 'planning',
      status,
      agent: 'native',
      model: 'moonshotai/kimi-k2-thinking',
      intendedModel: 'moonshotai/kimi-k2-thinking',
      executedModel: 'moonshotai/kimi-k2-thinking',
      executionEvidence: {
        status: 'direct',
        source: 'provider-response',
        identityVerdict: 'match',
        responseId: 'gen-xyz',
        recordedAt: '2026-10-30T16:07:16Z',
      },
      modelAttributionEligible: false,
      modelAttributionIneligibleReason: 'stage_not_completed',
    });
  }

  // protects: HOK-3322 — approve_plan rewrote the native planning result and
  // erased its direct provider-response evidence. The merge rule now keeps it.
  it('keeps direct provider-response evidence across a later completed write with no flags', () => {
    const existing = priorDirect('awaiting_user');
    const fields = executionTruthFields({
      status: 'completed',
      flags: { agent: 'native-openrouter', model: 'moonshotai/kimi-k2-thinking' },
      existing,
      now: '2026-10-30T21:00:00Z',
    });
    assert.equal(fields.executedModel, 'moonshotai/kimi-k2-thinking');
    assert.equal(fields.executionEvidence?.status, 'direct');
    assert.equal(fields.executionEvidence?.source, 'provider-response');
    assert.equal(fields.executionEvidence?.identityVerdict, 'match');
    assert.equal(fields.executionEvidence?.recordedAt, '2026-10-30T16:07:16Z');
    assert.equal(fields.modelAttributionEligible, true);
    assert.equal(fields.modelAttributionIneligibleReason, undefined);
  });

  // protects: the operator reset — an `update` with only --model-attribution-eligible
  // / --execution-evidence-detail used to run executionTruthFields and reset
  // executedModel to null.
  it('keeps direct evidence when only a non-model-replacing flag was passed', () => {
    const existing = priorDirect('completed');
    const fields = executionTruthFields({
      status: 'completed',
      flags: {
        'model-attribution-eligible': 'true',
        'execution-evidence-detail': 'operator-note: evidence independently reviewed',
      },
      existing,
      now: '2026-10-30T21:00:00Z',
    });
    assert.equal(fields.executedModel, 'moonshotai/kimi-k2-thinking');
    assert.equal(fields.executionEvidence?.status, 'direct');
    assert.equal(fields.executionEvidence?.source, 'provider-response');
    assert.equal(fields.executionEvidence?.detail, undefined);
  });

  it('resets to missing when a newer launch supersedes the recorded evidence', () => {
    const existing = priorDirect('awaiting_user');
    const fields = executionTruthFields({
      status: 'completed',
      flags: {},
      existing,
      now: '2026-10-31T10:00:00Z',
      latestLaunchAt: '2026-10-31T09:00:00Z', // > recordedAt
    });
    assert.equal(fields.executedModel, null);
    assert.equal(fields.executionEvidence?.status, 'missing');
    assert.equal(fields.modelAttributionEligible, false);
    assert.equal(fields.modelAttributionIneligibleReason, 'missing_execution_evidence');
  });

  it('resets to missing when newAttempt is set', () => {
    const existing = priorDirect('awaiting_user');
    const fields = executionTruthFields({
      status: 'running',
      flags: {},
      existing,
      now: '2026-10-30T21:00:00Z',
      newAttempt: true,
    });
    assert.equal(fields.executedModel, null);
    assert.equal(fields.executionEvidence?.status, 'missing');
  });

  it('replaces evidence when an explicit --executed-model is passed', () => {
    const existing = priorDirect('awaiting_user');
    const fields = executionTruthFields({
      status: 'completed',
      flags: { 'executed-model': 'different/model', 'execution-evidence-status': 'contradicted' },
      existing,
      now: '2026-10-30T21:00:00Z',
    });
    assert.equal(fields.executedModel, 'different/model');
    assert.equal(fields.executionEvidence?.status, 'contradicted');
  });

  it('treats two spellings of one registry entry as equivalent for runtime_fallback', () => {
    const existing = makeResult({
      stage: 'planning',
      status: 'awaiting_user',
      model: 'kimi-k2-thinking', // registry id spelling
      intendedModel: 'kimi-k2-thinking',
      executedModel: 'moonshotai/kimi-k2-thinking', // wire-id spelling
      executionEvidence: {
        status: 'direct',
        source: 'provider-response',
        recordedAt: '2026-10-30T16:07:16Z',
      },
    });
    const fields = executionTruthFields({
      status: 'completed',
      flags: { model: 'kimi-k2-thinking' },
      existing,
      now: '2026-10-30T21:00:00Z',
    });
    // Two spellings of one registry entry — eligibility must be true, no reason.
    assert.equal(fields.modelAttributionEligible, true);
    assert.equal(fields.modelAttributionIneligibleReason, undefined);
  });

  it('explicit --model-attribution-eligible true clears a stale runtime_fallback reason', () => {
    const existing = makeResult({
      stage: 'planning',
      status: 'completed',
      model: 'kimi-k2-thinking',
      executedModel: 'moonshotai/kimi-k2-thinking',
      executionEvidence: {
        status: 'direct',
        source: 'provider-response',
        recordedAt: '2026-10-30T16:07:16Z',
      },
      modelAttributionEligible: true,
      modelAttributionIneligibleReason: 'runtime_fallback',
    });
    const fields = executionTruthFields({
      status: 'completed',
      flags: { 'model-attribution-eligible': 'true' },
      existing,
      now: '2026-10-30T21:00:00Z',
    });
    assert.equal(fields.modelAttributionEligible, true);
    // The key is always returned (undefined when eligible) so the caller's
    // spread clears a stale reason.
    assert.equal('modelAttributionIneligibleReason' in fields, true);
    assert.equal(fields.modelAttributionIneligibleReason, undefined);
  });

  it('flags runtime_fallback for genuinely different models', () => {
    const fields = executionTruthFields({
      status: 'completed',
      flags: { 'executed-model': 'gpt-5' },
      existing: makeResult({ status: 'running', model: 'claude-opus-5-5' }),
      now: '2026-10-30T21:00:00Z',
    });
    assert.equal(fields.modelAttributionEligible, false);
    assert.equal(fields.modelAttributionIneligibleReason, 'runtime_fallback');
  });

  // protects: the acceptance invariant — no rewrite downgrades direct to missing.
  it('never downgrades direct evidence to missing without newAttempt or supersession', () => {
    const prior = priorDirect('awaiting_user');
    // Exhaustive (prior-status × write-status × 2 non-evidence-replacing flag subsets).
    const priorStatuses: StageResult['status'][] = ['running', 'awaiting_user', 'completed', 'failed', 'aborted'];
    const writeStatuses: StageResult['status'][] = ['running', 'awaiting_user', 'completed', 'failed', 'aborted'];
    const nonReplacingFlagSets: Record<string, string>[] = [
      {},
      { agent: 'claude', model: 'different-intent-model' },
      { notes: 'Plan approved by user' },
    ];
    for (const priorStatus of priorStatuses) {
      for (const writeStatus of writeStatuses) {
        for (const flags of nonReplacingFlagSets) {
          const fields = executionTruthFields({
            status: writeStatus,
            flags,
            existing: { ...prior, status: priorStatus },
            now: '2026-10-30T21:00:00Z',
          });
          assert.equal(
            fields.executionEvidence?.status,
            'direct',
            `priorStatus=${priorStatus} writeStatus=${writeStatus} flags=${JSON.stringify(flags)}: evidence downgraded`,
          );
          assert.equal(
            fields.executedModel,
            'moonshotai/kimi-k2-thinking',
            `priorStatus=${priorStatus} writeStatus=${writeStatus} flags=${JSON.stringify(flags)}: executedModel lost`,
          );
        }
      }
    }
  });

  // protects: a completed write with no ownership rows (ownership file missing)
  // keeps evidence; the resolver passes latestLaunchAt=null for legacy state.
  it('keeps direct evidence when latestLaunchAt is null', () => {
    const existing = priorDirect('awaiting_user');
    const fields = executionTruthFields({
      status: 'completed',
      flags: {},
      existing,
      now: '2026-10-30T21:00:00Z',
      latestLaunchAt: null,
    });
    assert.equal(fields.executionEvidence?.status, 'direct');
  });
});

// protects: a native completion preserves its launch stamp; a late writer
// cannot adopt the stamp of a replacement result already owning the path.
describe('stage result task-run identity', () => {
  it('CLI launch resolves the registered branch through the canonical task resolver', async () => {
    const repo=await fs.mkdtemp(path.join(os.tmpdir(),'stage-run-repo-'));
    try {
      const fd=path.join(repo,'features','run-stamp'); await fs.mkdir(fd,{recursive:true});
      await fs.mkdir(path.join(repo,'.wavemill'),{recursive:true});
      execFileSync('git',['init','-q','-b','task/run-stamp',repo]);
      execFileSync('git',['-C',repo,'-c','user.name=test','-c','user.email=test@example.invalid','commit','-q','--allow-empty','-m','init']);
      await fs.writeFile(path.join(repo,'.wavemill','workflow-state.json'),JSON.stringify(buildWorkflowState({'HOK-1':{runId:'HOK-1:epoch:1794600000',worktree:repo,slug:'run-stamp',branch:'task/run-stamp'}})));
      execFileSync(process.execPath,['tools/stage-result-cli.ts','write',fd,'coding','running'],{cwd:process.cwd(),env:{...process.env,REPO_DIR:repo,WAVEMILL_MILLED_REPO_DIR:repo,NODE_OPTIONS:'--experimental-strip-types --disable-warning=ExperimentalWarning'}});
      assert.equal((await readStageResult(fd,'coding'))?.runId,'HOK-1:epoch:1794600000');
    } finally {await fs.rm(repo,{recursive:true,force:true});}
  });

  it('CLI preserves an explicit launch run when completing a stage', async () => {
    const dir=await fs.mkdtemp(path.join(os.tmpdir(),'stage-run-cli-'));
    try {
      execFileSync(process.execPath,['tools/stage-result-cli.ts','write',dir,'coding','running','--run-id','original-run'],{cwd:process.cwd(),env:{...process.env,NODE_OPTIONS:'--experimental-strip-types --disable-warning=ExperimentalWarning'}});
      execFileSync(process.execPath,['tools/stage-result-cli.ts','write',dir,'coding','completed'],{cwd:process.cwd(),env:{...process.env,NODE_OPTIONS:'--experimental-strip-types --disable-warning=ExperimentalWarning',WAVEMILL_EXPECTED_RUN_ID:'HOK-1=replacement-run'}});
      assert.equal((await readStageResult(dir,'coding'))?.runId,'original-run');
    } finally {await fs.rm(dir,{recursive:true,force:true});}
  });

  it('late CLI writes and updates keep the captured run after replacement launch', async () => {
    const repo=await fs.mkdtemp(path.join(os.tmpdir(),'stage-late-cli-'));
    const fd=path.join(repo,'features','run-stamp');
    try {
      await fs.mkdir(fd,{recursive:true});
      await fs.mkdir(path.join(repo,'.wavemill'),{recursive:true});
      execFileSync('git',['init','-q','-b','task/run-stamp',repo]);
      execFileSync('git',['-C',repo,'-c','user.name=test','-c','user.email=test@example.invalid','commit','-q','--allow-empty','-m','init']);
      await fs.writeFile(path.join(repo,'.wavemill','workflow-state.json'),JSON.stringify(buildWorkflowState({'HOK-1':{runId:'replacement-run',worktree:repo,slug:'run-stamp',branch:'task/run-stamp'}})));
      const env={...process.env,REPO_DIR:repo,WAVEMILL_MILLED_REPO_DIR:repo,NODE_OPTIONS:'--experimental-strip-types --disable-warning=ExperimentalWarning'};
      for (const command of ['write','update']) {
        execFileSync(process.execPath,['tools/stage-result-cli.ts','write',fd,'coding','running','--run-id','replacement-run'],{cwd:process.cwd(),env});
        const args=command==='write' ? ['write',fd,'coding','completed'] : ['update',fd,'coding','--status','completed'];
        execFileSync(process.execPath,['tools/stage-result-cli.ts',...args],{cwd:process.cwd(),env:{...env,WAVEMILL_EXPECTED_RUN_ID:'HOK-1=original-run'}});
        const late=await readStageResult(fd,'coding');
        assert.equal(late?.runId,'replacement-run',command+' preserves replacement launch');
        assert.equal(late?.status,'running');
        const key=createHash('sha256').update('original-run').digest('hex');
        const archived=JSON.parse(await fs.readFile(path.join(fd,'.stale-artifacts','late-results',key,'.coding-result.json'),'utf8'));
        assert.equal(archived.runId,'original-run');
        assert.equal(archived.status,'completed');
        assert.equal(stageResultRunIdentity(archived,'replacement-run'),'stale');
      }
    } finally {await fs.rm(repo,{recursive:true,force:true});}
  });

  it('keeps the launch run on completion and never relabels a different launch', async () => {
    const dir=await fs.mkdtemp(path.join(os.tmpdir(),'stage-run-'));
    try {
      const startedAt='2026-11-14T10:00:00Z';
      const launch={stage:'coding' as const,status:'running' as const,runId:'original-run',startedAt,finishedAt:null,agent:'claude',model:'model',notes:''};
      await writeStageResult(dir,launch);
      const {runId,...completion}=launch;
      await writeStageResult(dir,{...completion,status:'completed'});
      assert.equal((await readStageResult(dir,'coding'))?.runId,'original-run');
      await writeStageResult(dir,{...launch,runId:'replacement-run',startedAt:'2026-11-14T11:00:00Z'});
      await writeStageResult(dir,{...completion,status:'completed'});
      const late=await readStageResult(dir,'coding');
      assert.equal(late?.runId,undefined);
      assert.equal(stageResultRunIdentity(late!,'HOK-1:epoch:1794668400'),'stale');
    } finally {await fs.rm(dir,{recursive:true,force:true});}
  });
  it('uses exact run stamps and treats missing legacy launch evidence as unknown', () => {
    const run='HOK-1:epoch:1794600000';
    assert.equal(stageResultRunIdentity({runId:run,startedAt:''},run),'current');
    assert.equal(stageResultRunIdentity({runId:'old',startedAt:new Date().toISOString()},run),'stale');
    assert.equal(stageResultRunIdentity({startedAt:''},run),'unverifiable');
    assert.equal(stageResultRunIdentity({startedAt:''},null),'legacy');
  });
});


it('binds the current ownership launch and preserves it through completion and history', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'stage-lineage-'));
  try {
    await writeStageResultWithHistory(dir, 'coding', { status: 'running' });
    const row = appendOwnershipRow(dir, { sessionRef: 's', harness: 'native', kind: 'coding', model: 'm', taskIdentity: { taskId: 'HOK-1', sdkRunId: '018f0000-0000-7000-8000-000000000001' } });
    assert.ok(row.attemptRef);
    assert.equal(await bindStageAttempt(dir, 'coding', row.attemptRef), true);
    await updateStageResult(dir, 'coding', { status: 'failed' });
    const current = await readStageResult(dir, 'coding');
    assert.ok(current);
    const staleRef = { ...row.attemptRef, stage_attempt_id: '018f0000-0000-7000-8000-000000000002' };
    await updateStageResult(dir, 'coding', { attemptRef: staleRef });
    assert.deepEqual((await readStageResult(dir, 'coding'))?.attemptRef, row.attemptRef);
    await writeStageResult(dir, { ...current, attemptRef: staleRef, notes: 'late' });
    assert.notEqual((await readStageResult(dir, 'coding'))?.notes, 'late');
    assert.deepEqual((await readStageResult(dir, 'coding'))?.attemptRef, row.attemptRef);
    await writeStageResultWithHistory(dir, 'coding', { status: 'running' });
    const next = await readStageResult(dir, 'coding');
    assert.equal(next?.attemptRef, undefined);
    assert.deepEqual(next?.history?.[0].attemptRef, row.attemptRef);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});


it('fences a stale SDK run even when legacy run IDs collide', async () => {
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'sdk-run-fence-'));
  try {
    const dir = path.join(repo, 'features', 'run-stamp');
    await fs.mkdir(dir, { recursive: true });
    await fs.mkdir(path.join(repo, '.wavemill'), { recursive: true });
    await fs.writeFile(path.join(repo, '.wavemill', 'workflow-state.json'), JSON.stringify(buildWorkflowState({
      'HOK-1': { runId: 'legacy', sdkRunId: '018f0000-0000-7000-8000-000000000001', worktree: repo, slug: 'run-stamp', branch: 'task/run-stamp' },
    })));
    let published = false;
    const result = makeResult({ stage: 'coding', runId: 'legacy', attemptRef: { task_id: 'HOK-1', run_id: '018f0000-0000-7000-8000-000000000002' } });
    await withStageResultRunFence({ featureDir: dir, result, repoDir: repo, branchName: 'task/run-stamp' }, async () => { published = true; });
    assert.equal(published, false);
  } finally { await fs.rm(repo, { recursive: true, force: true }); }
});

// ── HOK-3547: prior-blocker reconciliation in the shared ready gate ──
describe('reconcileReviewBlockers / ready gate (HOK-3547)', () => {
  const prior = [
    { id: 'rb-000000000001', description: 'journey never reaps the primary row' },
    { id: 'rb-000000000002', description: 'lock-release failure not injected' },
  ];
  const passingReady = { exitCode: 0, verdict: 'ready' as const, iterations: 1, blockerCount: 0 };
  const evidence = 'verified with bash tests/journeys/run-journeys.sh x (pass)';

  it('accepts exactly one valid resolution per obligation', () => {
    const result = reconcileReviewBlockers(prior, [
      { id: 'rb-000000000001', status: 'fixed', evidence },
      { id: 'rb-000000000002', status: 'disputed', evidence: 'the journey already injects it at line 88' },
    ]);
    assert.equal(result.ok, true);
    assert.equal(reviewOutcomePassesReadyGate({ ...passingReady, priorBlockers: prior, blockerResolutions: [
      { id: 'rb-000000000001', status: 'fixed', evidence },
      { id: 'rb-000000000002', status: 'disputed', evidence: 'the journey already injects it at line 88' },
    ] }), true);
  });

  it('refuses a fresh ready verdict with absent, partial, duplicate, invalid or unknown resolutions', () => {
    assert.equal(reviewOutcomePassesReadyGate({ ...passingReady, priorBlockers: prior }), false);
    const partial = reconcileReviewBlockers(prior, [{ id: 'rb-000000000001', status: 'fixed', evidence }]);
    assert.deepEqual(partial.missing, ['rb-000000000002']);
    const duplicate = reconcileReviewBlockers(prior.slice(0, 1), [
      { id: 'rb-000000000001', status: 'fixed', evidence },
      { id: 'rb-000000000001', status: 'disputed', evidence },
    ]);
    assert.deepEqual(duplicate.duplicate, ['rb-000000000001']);
    const invalid = reconcileReviewBlockers(prior.slice(0, 1), [{ id: 'rb-000000000001', status: 'fixed', evidence: 'ok' }]);
    assert.deepEqual(invalid.invalid, ['rb-000000000001']);
    const badStatus = reconcileReviewBlockers(prior.slice(0, 1), [{ id: 'rb-000000000001', status: 'ignored', evidence }]);
    assert.equal(badStatus.ok, false);
    const unknown = reconcileReviewBlockers(prior.slice(0, 1), [
      { id: 'rb-000000000001', status: 'fixed', evidence },
      { id: 'rb-ffffffffffff', status: 'fixed', evidence },
    ]);
    assert.deepEqual(unknown.unknown, ['rb-ffffffffffff']);
  });

  it('leaves results without obligations on the legacy rule', () => {
    assert.equal(reviewOutcomePassesReadyGate(passingReady), true);
    assert.equal(reviewOutcomePassesReadyGate({ ...passingReady, priorBlockers: [] }), true);
  });

  it('reads obligations from either artifact shape and fails closed on a malformed list', () => {
    const topLevel = extractReviewOutcome({
      stage: 'review', status: 'completed', startedAt: '', finishedAt: null, agent: '', model: '', notes: '',
      artifacts: { type: 'review', ...passingReady, priorBlockers: prior } as never,
    });
    assert.equal(reviewOutcomePassesReadyGate(topLevel), false);
    const nested = extractReviewOutcome({
      stage: 'review', status: 'completed', startedAt: '', finishedAt: null, agent: '', model: '', notes: '',
      artifacts: { review: { ...passingReady }, priorBlockers: prior } as never,
    });
    assert.equal(reviewOutcomePassesReadyGate(nested), false);
    const malformed = extractReviewOutcome({
      stage: 'review', status: 'completed', startedAt: '', finishedAt: null, agent: '', model: '', notes: '',
      artifacts: { type: 'review', ...passingReady, priorBlockers: 'oops' } as never,
    });
    assert.equal(reviewOutcomePassesReadyGate(malformed), false);
  });
});

// ────────────────────────────────────────────────────────────────
// decideReviewFinished (HOK-3690)
// ────────────────────────────────────────────────────────────────


const HEAD = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2';
const ATTEMPT_REF = { task_id: 'HOK-9999', run_id: 'run-aaa', stage_attempt_id: 'attempt-bbb' };

function makeReviewResult(overrides: Partial<StageResult> = {}): StageResult {
  return {
    stage: 'review',
    status: 'running',
    startedAt: '2026-12-15T14:16:00Z',
    finishedAt: null,
    agent: 'claude',
    model: 'claude-haiku-4-5',
    notes: '',
    attemptRef: ATTEMPT_REF,
    ...overrides,
  };
}

function makeReadyIteration(headSha: string): ReviewIterationRecord {
  return {
    iteration: 1,
    source: 'tool',
    verdict: 'ready',
    headSha,
    recordedAt: '2026-12-15T14:21:59Z',
    findings: [],
    attemptRef: ATTEMPT_REF,
  };
}

describe('decideReviewFinished', () => {
  it('returns in-flight when no head', () => {
    const result = decideReviewFinished(null, null, { settled: true });
    assert.equal(result.kind, 'in-flight');
    assert.equal(result.reason, 'no-head');
  });

  it('returns in-flight when agent not settled', () => {
    const sr = makeReviewResult({
      artifacts: { type: 'review', reviewIterations: [makeReadyIteration(HEAD)] } as never,
    });
    const result = decideReviewFinished(sr, HEAD, { settled: false });
    assert.equal(result.kind, 'in-flight');
  });

  it('returns in-flight when disposition is null', () => {
    const result = decideReviewFinished(null, HEAD, null);
    assert.equal(result.kind, 'in-flight');
  });

  it('returns completed with ready verdict when settled + bound iteration at head', () => {
    const sr = makeReviewResult({
      artifacts: { type: 'review', reviewIterations: [makeReadyIteration(HEAD)] } as never,
    });
    const result = decideReviewFinished(sr, HEAD, { settled: true });
    assert.equal(result.kind, 'completed');
    assert.equal(result.outcome?.verdict, 'ready');
  });

  it('returns completed with not_ready verdict when settled + bound not_ready iteration at head', () => {
    const iteration: ReviewIterationRecord = {
      iteration: 1, source: 'tool', verdict: 'not_ready', headSha: HEAD,
      recordedAt: '2026-12-15T14:21:59Z', findings: [], attemptRef: ATTEMPT_REF,
    };
    const sr = makeReviewResult({
      artifacts: { type: 'review', reviewIterations: [iteration] } as never,
    });
    const result = decideReviewFinished(sr, HEAD, { settled: true });
    assert.equal(result.kind, 'completed');
    assert.equal(result.outcome?.verdict, 'not_ready');
  });

  it('returns no-usable-verdict when settled but iteration is at a different head', () => {
    const OTHER_HEAD = 'b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3';
    const sr = makeReviewResult({
      artifacts: { type: 'review', reviewIterations: [makeReadyIteration(OTHER_HEAD)] } as never,
    });
    const result = decideReviewFinished(sr, HEAD, { settled: true });
    assert.equal(result.kind, 'no-usable-verdict');
    assert.equal(result.reason, 'no-bound-iteration-at-head');
  });

  it('returns no-usable-verdict when settled but iteration is from a different attempt', () => {
    const differentAttempt = { task_id: 'HOK-9999', run_id: 'run-ccc', stage_attempt_id: 'attempt-ddd' };
    const iteration: ReviewIterationRecord = {
      iteration: 1, source: 'tool', verdict: 'ready', headSha: HEAD,
      recordedAt: '2026-12-15T14:21:59Z', findings: [], attemptRef: differentAttempt,
    };
    const sr = makeReviewResult({
      artifacts: { type: 'review', reviewIterations: [iteration] } as never,
    });
    const result = decideReviewFinished(sr, HEAD, { settled: true });
    assert.equal(result.kind, 'no-usable-verdict');
  });

  it('returns no-usable-verdict when settled but no iteration at all', () => {
    const sr = makeReviewResult({
      artifacts: { type: 'review' } as never,
    });
    const result = decideReviewFinished(sr, HEAD, { settled: true });
    assert.equal(result.kind, 'no-usable-verdict');
  });

  it('returns no-usable-verdict when stage result is null', () => {
    const result = decideReviewFinished(null, HEAD, { settled: true });
    assert.equal(result.kind, 'no-usable-verdict');
  });
});
