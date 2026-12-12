import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { gatherTaskProgressInputs } from './task-progress.ts';

const attemptRef = {
  task_id: 'HOK-3605',
  run_id: '019b4a65-7b3a-7e28-b671-47f6f431c216',
  stage_attempt_id: '019b4a65-7b3a-7e28-b671-47f6f431c217',
};

test('launcher exit is evidence only for the identical bound attempt', () => {
  const featureDir = mkdtempSync(join(tmpdir(), 'hok3605-attempt-'));
  try {
    const exit = (ref: typeof attemptRef | undefined) => ({
      archivedAt: '2026-11-16T10:01:00.000Z',
      payload: {
        writer: 'launcher', kind: 'agent-exit', phase: 'coding', timestamp: 1794823260,
        ...(ref ? { attemptRef: ref } : {}),
      },
    });
    writeFileSync(join(featureDir, '.terminal-history.jsonl'), [
      exit({ ...attemptRef, stage_attempt_id: '019b4a65-7b3a-7e28-b671-47f6f431c218' }),
      exit(undefined),
    ].map(JSON.stringify).join('\n') + '\n');
    assert.equal(gatherTaskProgressInputs({ issue: 'HOK-3605', featureDir, phase: 'coding', boundAttemptRef: attemptRef }).agentExited, null);

    writeFileSync(join(featureDir, '.terminal-history.jsonl'), `${JSON.stringify(exit(attemptRef))}\n`);
    assert.equal(gatherTaskProgressInputs({ issue: 'HOK-3605', featureDir, phase: 'coding', boundAttemptRef: attemptRef }).agentExited?.source, 'launcher');
  } finally {
    rmSync(featureDir, { recursive: true, force: true });
  }
});
