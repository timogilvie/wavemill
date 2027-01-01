// Regression test for HOK-3811: operator reroute dropped at the plan→code
// handoff (HOK-3801 incident, 2026-12-30).
//
// Replay the HOK-3801 incident timeline in code:
//   1. Hokusai recommends claude-haiku-5-5 (lowest_cost arm). Initial route written.
//   2. Operator issues reroute to claude-sonnet-5-5 (22:47:21.964).
//   3. Route job runs, writes .post-expansion-route.json (22:47:46).
//   4. apply_expanded_route_if_present reads the executed model (now 22:47:50).
//
// Before the fix, step 3 overwrote .post-expansion-route.json with a bare
// writeFileSync that discarded the operator override, and step 4 read the
// top-level .coder (haiku) instead of stageRoutes.coder.executed. After the
// fix, the operator override is carried forward and the correct model is read.
//
// Fixture provenance: synthetic — the actual HOK-3801 artifact contents were
// not captured. See tests/fixtures/incident-replay/real/hok3811-reroute-dropped-at-handoff/README.md
// for timestamps, notes, and the unobserved 22:47:21–22:47:43 window.

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { describe, it } from 'node:test';
import {
  writeExpandedRouteCarryingOverrides,
  readRecordedStageModel,
  appendRouteOverrideToFeatureDir,
} from './route-artifact.ts';
import type { WorkflowRouteDecision } from './workflow-router.ts';

function hok3811Decision(coder: string): WorkflowRouteDecision {
  return {
    planner: 'claude-sonnet-5',
    coder,
    reviewer: 'claude-sonnet-5',
    planDepth: 'medium',
    codeDepth: 'medium',
    reviewRecommended: 'standard',
    expectedSuccess: 0.75,
    expectedCostPlan: 0.5,
    expectedCostCode: 1.2,
    expectedCostReview: 0.3,
    confidence: 0.72,
    reasoning: [],
    signals: { taskType: 'feature', promptLength: 'medium', complexityScore: 0.4, fileTypes: [], riskScore: 0.2 },
  };
}

describe('HOK-3811 incident replay: operator reroute during planning', () => {
  it('REQ-F9: reroute before the route job → carried through expansion → correct model read back', async () => {
    // The incident: Hokusai recommends haiku; operator reroutes to sonnet.
    const M_hok = 'claude-haiku-5-5';
    const M_op = 'claude-sonnet-5-5';

    const d = mkdtempSync(join(tmpdir(), 'hok3811-replay-'));
    try {
      // T=0: Initial route written (Hokusai's lowest_cost recommendation).
      // At this point only the top-level fields exist (pre-HOK-3363 format
      // or freshly written without stageRoutes).
      writeFileSync(join(d, '.initial-route.json'), JSON.stringify({
        planner: 'claude-sonnet-5',
        coder: M_hok,
        reviewer: 'claude-sonnet-5',
      }));

      // T=22:47:21.964: Operator reroutes the coder to claude-sonnet-5-5.
      // appendRouteOverrideToFeatureDir writes stageRoutes.coder.overrides.
      await appendRouteOverrideToFeatureDir(d, 'coder', M_op, {
        source: 'operator',
        reason: 'operator_force_reroute',
        from: M_hok,
      });

      // Verify operator override is written to .initial-route.json stageRoutes.
      const afterReroute = JSON.parse(readFileSync(join(d, '.initial-route.json'), 'utf-8'));
      assert.equal(afterReroute.stageRoutes?.coder?.executed, M_op);

      // T=22:47:46: Route job writes .post-expansion-route.json.
      // Before the fix: bare writeFileSync discarded the operator override.
      // After the fix: writeExpandedRouteCarryingOverrides carries it forward.
      const freshDecision = hok3811Decision(M_hok); // Hokusai still returns haiku
      await writeExpandedRouteCarryingOverrides(d, freshDecision);

      // T=22:47:50: apply reads the executed model from stageRoutes.
      // Before the fix: returns M_hok (top-level .coder), coding launched on haiku.
      // After the fix: returns M_op (stageRoutes.coder.executed), coding on sonnet.
      const record = await readRecordedStageModel(d, 'coder');
      assert.ok(record, 'route record must exist after expansion');
      assert.equal(record.model, M_op,
        `expected coding to launch on ${M_op} (operator reroute), got ${record.model}`);
      assert.equal(record.source, 'post-expansion');

      // The post-expansion route carries the operator override and records Hokusai's
      // recommendation separately so Hokusai can learn from the difference.
      const expanded = JSON.parse(readFileSync(join(d, '.post-expansion-route.json'), 'utf-8'));
      assert.equal(expanded.coder, M_hok, 'top-level .coder keeps Hokusai\'s recommendation');
      assert.equal(expanded.stageRoutes?.coder?.executed, M_op, 'executed reflects the operator override');
      const ops = (expanded.stageRoutes?.coder?.overrides as Array<{ source: string }> | undefined) ?? [];
      assert.ok(ops.some((o) => o.source === 'operator'),
        'at least one operator override must be in stageRoutes.coder.overrides');
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });

  it('negative sub-case: without the reroute, coding launches on Hokusai\'s recommendation (fixture discriminates)', async () => {
    const M_hok = 'claude-haiku-5-5';

    const d = mkdtempSync(join(tmpdir(), 'hok3811-replay-neg-'));
    try {
      // T=0: Initial route written, no operator reroute.
      writeFileSync(join(d, '.initial-route.json'), JSON.stringify({
        planner: 'claude-sonnet-5',
        coder: M_hok,
        reviewer: 'claude-sonnet-5',
      }));

      // Route job runs without any prior operator override.
      await writeExpandedRouteCarryingOverrides(d, hok3811Decision(M_hok));

      const record = await readRecordedStageModel(d, 'coder');
      assert.ok(record, 'route record must exist');
      assert.equal(record.model, M_hok,
        `without a reroute, coding should launch on Hokusai's ${M_hok}`);
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });
});
