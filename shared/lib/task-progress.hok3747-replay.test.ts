/**
 * HOK-3747 incident replay (HOK-3231): a force quit with a coding task and a
 * review task in flight recorded only the launcher's bare `agent-exit` for
 * each stage, indistinguishable from the agent giving up on its own.
 * Recovery charged a retry and stamped the failure `native-unclassified` for
 * both HOK-3442 (coding) and HOK-3688 (review). See the fixture README for
 * the evidence.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { gatherTaskProgressInputs } from './task-progress.ts';
import { classifyArmFault } from './arm-failure-taxonomy.ts';

const repoRoot = join(import.meta.dirname, '..', '..');
const fixtureDir = join(repoRoot, 'tests', 'fixtures', 'incident-replay', 'real', 'hok3747-force-quit-resume');
const incident = JSON.parse(readFileSync(join(fixtureDir, 'incident.json'), 'utf8')) as {
  issue: string;
  stages: Array<{ task: string; phase: string; launcherAgentExit: { at: string; exitCode: number } }>;
};

test('HOK-3747 replay: fixture shape matches the recorded incident', () => {
  assert.equal(incident.issue, 'HOK-3747');
  assert.deepEqual(incident.stages.map((s) => s.task), ['HOK-3442', 'HOK-3688']);
  assert.deepEqual(incident.stages.map((s) => s.phase), ['coding', 'review']);
});

for (const stage of incident.stages) {
  test(`HOK-3747 replay (${stage.task} ${stage.phase}): with the quit-teardown's controller-termination fact, the exit is harness-fault with no retry evidence`, () => {
    const tmp = mkdtempSync(join(tmpdir(), 'task-progress-hok3747-'));
    try {
      const featureDir = join(tmp, 'features', 'testslug');
      mkdirSync(featureDir, { recursive: true });
      const ref = { task_id: stage.task, run_id: '019b4a65-7b3a-7e28-b671-47f6f431c300', stage_attempt_id: '019b4a65-7b3a-7e28-b671-47f6f431c301' };
      const quitTs = Math.floor(Date.parse(incident.stages.find((s) => s.task === stage.task)!.launcherAgentExit.at) / 1000);

      // The launcher's own bare agent-exit — present in both the pre- and
      // post-fix shapes, since it is the launcher's unconditional record of
      // the process ending, quit or not.
      const launcherLine = {
        archivedAt: stage.launcherAgentExit.at, reason: 'launcher-exit', session: 'sess', issue: stage.task,
        payload: { state: 'idle', event: 'agent_exit', writer: 'launcher', kind: 'agent-exit', phase: stage.phase, timestamp: quitTs, exitCode: stage.launcherAgentExit.exitCode, attemptRef: ref },
      };
      // HOK-3359/HOK-3747: stage_agent_teardown's controller-termination
      // fact, written by wavemill_teardown_active_stages_for_quit before the
      // session is killed. Always at/after the launcher's own record.
      const controllerLine = {
        archivedAt: stage.launcherAgentExit.at, reason: 'operator-quit', session: 'sess', issue: stage.task,
        payload: { state: 'idle', event: 'controller_termination', writer: 'controller', kind: 'controller-termination', reason: 'operator-quit', phase: stage.phase, timestamp: quitTs, attemptRef: ref },
      };

      // Without the fix's fact (the pre-HOK-3747 `tmux kill-session` shape):
      // only the launcher's bare agent-exit is visible, with no reason.
      writeFileSync(join(featureDir, '.terminal-history.jsonl'), JSON.stringify(launcherLine) + '\n');
      const withoutFact = gatherTaskProgressInputs({
        issue: stage.task, session: 'sess', featureDir,
        agentExitPhase: stage.phase, boundAttemptRef: ref,
      });
      assert.deepEqual(withoutFact.agentExited, { at: new Date(quitTs * 1000).toISOString(), source: 'launcher' });
      assert.equal(
        classifyArmFault({ failureKind: 'coding-exited-without-result', exitEvidence: { reason: withoutFact.agentExited?.reason ?? null } }),
        'model-fault',
        'without the controller-termination fact, the ambiguous launcher exit reproduces the historical model-fault charge',
      );

      // With the fix's fact: the controller-termination record wins and
      // carries reason "operator-quit" — classifyArmFault (HOK-3747) then
      // resolves harness-fault, never native-unclassified/model-fault.
      writeFileSync(join(featureDir, '.terminal-history.jsonl'), [launcherLine, controllerLine].map((l) => JSON.stringify(l)).join('\n') + '\n');
      const withFact = gatherTaskProgressInputs({
        issue: stage.task, session: 'sess', featureDir,
        agentExitPhase: stage.phase, boundAttemptRef: ref,
      });
      assert.deepEqual(withFact.agentExited, {
        at: new Date(quitTs * 1000).toISOString(), source: 'controller-termination', reason: 'operator-quit',
      });
      assert.equal(
        classifyArmFault({ failureKind: 'coding-exited-without-result', exitEvidence: { reason: withFact.agentExited?.reason ?? null } }),
        'harness-fault',
        'the quit-teardown fact must resolve harness-fault, never the model/native-unclassified charge the incident recorded',
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
}
