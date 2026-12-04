import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readMarker } from './transient-marker.ts';
import { describe, it } from 'node:test';
import { rerouteRefusedPlanner } from './planner-launch-reroute.ts';
import { makeOpenRouterReadyRepo } from './workflow-router-test-helpers.ts';
import type { WorkflowRouteDecision } from './workflow-router.ts';

describe('rerouteRefusedPlanner', () => {
  it('records a Hokusai planner replacement and never uses a local fallback', async () => {
    const { repoDir, cleanup } = makeOpenRouterReadyRepo();
    const featureDir = join(repoDir, 'features', 'hok-3517');
    try {
      mkdirSync(featureDir, { recursive: true });
      writeFileSync(join(featureDir, 'task-packet.md'), '# Task\n');
      writeFileSync(join(featureDir, '.phase-config.json'), JSON.stringify({
        planning: { model: 'gpt-5.6-terra', agent: 'codex', depth: 'medium', provider: 'openai' },
        coding: { model: 'claude-sonnet-4-5-20250929', agent: 'claude', depth: 'medium', provider: 'anthropic' },
        review: { model: 'claude-sonnet-4-5-20250929', agent: 'claude', mode: 'llm', provider: 'anthropic' },
      }));
      writeFileSync(join(featureDir, '.routing-complete'), JSON.stringify({ planner: 'gpt-5.6-terra' }));
      writeFileSync(join(featureDir, '.post-expansion-route.json'), JSON.stringify({ planner: 'gpt-5.6-terra' }));
      const route = async (): Promise<WorkflowRouteDecision> => ({ planner: 'claude-sonnet-4-5-20250929' } as WorkflowRouteDecision);
      const result = await rerouteRefusedPlanner({ repoDir, featureDir, issue: 'HOK-3517', refusedModels: ['gpt-5.6-terra'], refusal: { reason: 'retirement-window' }, route });
      assert.equal(result.status, 'rerouted');
      const exclusions = readMarker({ path: join(featureDir, '.planner-launch-exclusions.json'), kind: 'planner-launch-exclusions' });
      assert.equal(exclusions.status, 'present');
      assert.deepEqual(exclusions.status === 'present' ? exclusions.payload.condition?.expiresOn : [], ['head', 'operator-event']);
      assert.equal(JSON.parse(readFileSync(join(featureDir, '.phase-config.json'), 'utf8')).planning.model, 'claude-sonnet-4-5-20250929');
      const unavailable = await rerouteRefusedPlanner({ repoDir, featureDir, issue: 'HOK-3517', refusedModels: ['gpt-5.6-terra'], refusal: { reason: 'retirement-window' }, route: async () => { throw new Error('down'); } });
      assert.equal(unavailable.status, 'no-eligible');
    } finally { cleanup(); }
  });
});
