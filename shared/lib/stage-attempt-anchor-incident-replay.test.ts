import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { latestStageLaunch } from './session-ownership.ts';
import { gatherTaskProgressInputs } from './task-progress.ts';

test('HOK-3517 replay: foreign launch and anonymous exit cannot settle the bound coder', () => {
  const fixturePath = join(dirname(fileURLToPath(import.meta.url)), '../../tests/fixtures/incident-replay/real/hok3605-stray-launch-settles-coder/incident.json');
  const fixture = JSON.parse(readFileSync(fixturePath, 'utf8')) as {
    boundAttemptRef: { task_id: string; run_id: string; stage_attempt_id: string };
    ownershipRows: Parameters<typeof latestStageLaunch>[0];
    terminalRows: unknown[];
  };
  const live = latestStageLaunch(fixture.ownershipRows, 'coding', fixture.boundAttemptRef);
  assert.equal(live?.sessionRef, 'live-coder');
  assert.equal(live?.model, 'codex');

  const featureDir = mkdtempSync(join(tmpdir(), 'hok3605-replay-'));
  try {
    writeFileSync(join(featureDir, '.terminal-history.jsonl'), fixture.terminalRows.map(row => JSON.stringify(row)).join('\n') + '\n');
    const progress = gatherTaskProgressInputs({ issue: fixture.boundAttemptRef.task_id, featureDir, agentExitPhase: 'coding', boundAttemptRef: fixture.boundAttemptRef });
    assert.equal(progress.agentExited, null);
  } finally {
    rmSync(featureDir, { recursive: true, force: true });
  }
});
