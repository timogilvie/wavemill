import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { meterWorkflowCost } from '../../../shared/lib/sdk-task-cost/meter.ts';

/** Retained incident facts in an isolated repo, with deterministic SDK-priced response charges. */
export async function createTerminalFeedbackReplay(repoDir: string, turnLimit?: number) {
  const fixtureDir = dirname(fileURLToPath(import.meta.url));
  const fixture = JSON.parse(readFileSync(join(fixtureDir, 'incident.json'), 'utf8'));
  let events = readFileSync(join(fixtureDir, 'planning.jsonl'), 'utf8');
  if (turnLimit !== undefined) {
    let count = 0;
    events = events.split('\n').filter(line => {
      if (!line.trim()) return false;
      const event = JSON.parse(line);
      return event.type !== 'assistant_message' || count++ < turnLimit;
    }).join('\n') + '\n';
  }
  const featureDir = join(repoDir, '.wavemill/evals/artifacts/REPLAY-1_c');
  mkdirSync(join(featureDir, 'native-sessions'), { recursive: true });
  writeFileSync(join(featureDir, '.challenge-aborted.json'), JSON.stringify(fixture.termination));
  writeFileSync(join(featureDir, '.routing-complete'), JSON.stringify(fixture.route));
  writeFileSync(join(featureDir, '.post-expansion-route.json'), JSON.stringify(fixture.expandedRoute));
  writeFileSync(join(featureDir, 'task-packet.md'), '# Task\n\n## Objective\nUnify observer attention projection and alerts.\n\n## Acceptance\nOne push matches one attention item.');
  // HOK-3554: stage result carries executedModel + executionEvidence (HOK-3498
  // contract); the Hokusai submission reads this verbatim instead of re-resolving.
  writeFileSync(join(featureDir, '.planning-result.json'), JSON.stringify({
    stage: 'planning', status: 'failed', agent: 'native', model: 'z-ai/glm-5.3',
    attemptRef: { task_id: 'REPLAY-1_c', run_id: '019b4a65-7b3a-7e28-b671-47f6f431c216', stage_attempt_id: '019b4a65-7b3a-7e28-b671-47f6f431c217' },
    executedModel: 'z-ai/glm-5.3',
    executionEvidence: { status: 'direct', source: 'provider-response' },
    budgetExhausted: fixture.termination.budgetExhausted,
  }));
  writeFileSync(join(featureDir, '.session-ownership.jsonl'), JSON.stringify({ schemaVersion: 1, type: 'launch', sessionRef: 'replay-planning', harness: 'native', kind: 'native-arm', stage: 'planning', model: 'z-ai/glm-5.3', launchedAt: '2026-11-08T23:04:40.989Z', attemptId: 'replay-plan', attemptRef: { task_id: 'REPLAY-1_c', run_id: '019b4a65-7b3a-7e28-b671-47f6f431c216', stage_attempt_id: '019b4a65-7b3a-7e28-b671-47f6f431c217' }, cwd: repoDir })+'\n');
  writeFileSync(join(featureDir, 'native-sessions/planning-REPLAY-1_c.jsonl'), events);
  const meteredCost = await meterWorkflowCost({ repoDir, worktreePath: repoDir, branchName: '', issueId: 'REPLAY-1_c', label: 'terminal-feedback-replay', now: () => new Date('2026-11-09T00:00:00Z'),
    exactPricing: { enabled: true, fetchGenerationCost: async () => ({ totalCostUsd: 0.01 }) } });
  return { record: fixture.record, featureDir, meteredCost };
}
