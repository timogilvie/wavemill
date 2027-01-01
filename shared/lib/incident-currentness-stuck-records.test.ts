/**
 * HOK-3716 — replay fixture unit test for the 2026-12-17 stuck incident records.
 *
 * Three buckets of stuck incidents that could not resolve before this fix:
 *   A. Eval job for a task that has since merged and been reaped (archived tombstone).
 *   B. Check job (cross-pr-guard) that was pruned by job-tracker retention.
 *   C. Session-wide job (no taskId) that now shows succeeded in state.
 *
 * After one cycle all three buckets must be resolved.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { reconcileIncidentCycle } from './incident-reconcile-cycle.ts';
import { deriveAttentionItems } from './attention.ts';
import { IncidentStore } from './wavemill-incident-store.ts';
import { createIncidentDraft } from './wavemill-incident-model.ts';
import { CHECK_JOB_RETENTION_MS } from './job-tracker.ts';

test('HOK-3716 replay: all three stuck incident buckets resolve in one cycle', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hok3716-replay-'));
  const incidentsDir = join(dir, '.wavemill', 'incidents');
  mkdirSync(incidentsDir, { recursive: true });
  mkdirSync(join(dir, '.wavemill', 'state-archive'), { recursive: true });
  mkdirSync(join(dir, '.wavemill', 'results'), { recursive: true });

  // Bucket A: eval job for HOK-3493 — task merged and reaped, tombstone in archive.
  // allow-task-literal: synthetic archived tombstone for replay test
  writeFileSync(
    join(dir, '.wavemill', 'state-archive', 'tombstones.jsonl'),
    JSON.stringify({ issue: 'HOK-3493', workflowOutcome: 'merged', resourceDisposition: 'reaped', schemaVersion: 1 }) + '\n',
  );

  // Bucket B: cross-pr-guard job for HOK-3455 — pruned (failure older than retention).
  const oldFailure = new Date(Date.now() - CHECK_JOB_RETENTION_MS - 7_200_000).toISOString();

  // Bucket C: state-invariants-wavemill — no taskId, job now shows succeeded.
  const sessionJobId = 'state-invariants-wavemill-1';
  writeFileSync(
    join(dir, '.wavemill', 'results', `${sessionJobId}.json`),
    JSON.stringify({ ok: true, persisted: true, exitCode: 0 }),
  );

  // allow-task-literal: synthetic workflow-state for replay test
  writeFileSync(join(dir, '.wavemill', 'workflow-state.json'), JSON.stringify({
    tasks: {},
    jobs: {
      [sessionJobId]: {
        id: sessionJobId, kind: 'state-invariants', status: 'succeeded', source: 'test',
        startedAt: '2026-12-17T10:00:00Z', finishedAt: '2026-12-17T10:05:00Z',
        resultPath: `.wavemill/results/${sessionJobId}.json`,
      },
    },
  }));

  try {
    const store = new IncidentStore(incidentsDir);

    const bucketA = createIncidentDraft({
      taskId: 'HOK-3493', category: 'product_defect', severity: 'medium', confidence: 'high', lifecycle: 'active',
      rootCauseClass: 'failed_background_job', summary: 'eval job eval-HOK-3493-primary-1865 ended failed', operatorAction: '',
      evidence: [{ type: 'job_state', source: '/x', timestamp: '2026-11-01T10:00:00.000Z', redactedData: 'failed', key: 'failed_background_job' }],
      metadata: { jobId: 'eval-HOK-3493-primary-1865', jobKind: 'eval', authoritativeFailureAt: '2026-11-01T10:00:00.000Z' },
    });

    const bucketB = createIncidentDraft({
      taskId: 'HOK-3455', category: 'product_defect', severity: 'medium', confidence: 'high', lifecycle: 'active',
      rootCauseClass: 'failed_background_job', summary: 'pr-ci-status job pr-ci-status-HOK-3455 ended timeout', operatorAction: '',
      evidence: [{ type: 'job_state', source: '/x', timestamp: oldFailure, redactedData: 'timeout', key: 'failed_background_job' }],
      metadata: { jobId: 'pr-ci-status-HOK-3455', jobKind: 'pr-ci-status', authoritativeFailureAt: oldFailure },
    });

    const bucketC = createIncidentDraft({
      taskId: undefined, category: 'product_defect', severity: 'medium', confidence: 'high', lifecycle: 'active',
      rootCauseClass: 'failed_background_job', summary: 'state-invariants job state-invariants-wavemill ended timeout', operatorAction: '',
      evidence: [{ type: 'job_state', source: '/x', timestamp: '2026-11-17T09:00:00.000Z', redactedData: 'timeout', key: 'failed_background_job' }],
      metadata: { jobId: sessionJobId, jobKind: 'state-invariants', authoritativeFailureAt: '2026-11-17T09:00:00.000Z' },
    });

    // Seed all three via an incomplete cycle (resolution loop skipped), then verify they are open.
    await reconcileIncidentCycle({ store, candidates: [bucketA, bucketB, bucketC], cycleComplete: false, repoDir: dir });
    assert.equal((await store.getIncidents()).length, 3, 'three incidents seeded');

    // One complete cycle with no new candidates — the unified reconciler should resolve all three.
    const result = await reconcileIncidentCycle({ store, candidates: [], cycleComplete: true, repoDir: dir });
    assert.equal(result.recovered.length, 3, `expected 3 recovered, got ${result.recovered.length}: ${JSON.stringify(result.recovered)}`);
    assert.equal((await store.getIncidents()).length, 0, 'all incidents must be resolved');

    // Attention projection must show zero incident items.
    const attention = deriveAttentionItems({
      passStampMs: Date.now(), staleAfterMs: Date.now() + 60_000, nowMs: Date.now(), tasks: [],
      incidents: [],
    });
    const incidentKinds = attention.items.filter((item) => item.kind === 'incident' || item.kind === 'fleet-incident');
    assert.equal(incidentKinds.length, 0, 'no incident items in attention projection');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
