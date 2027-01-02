// Regression test for HOK-3811: operator reroute dropped at the plan→code
// handoff (HOK-3801 incident, 2026-12-30).
//
// Replays the HOK-3801 incident timeline using evidence files from
// tests/fixtures/incident-replay/real/hok3811-reroute-dropped-at-handoff/:
//   1. Copy the bootstrap fixtures (routing-complete, phase-config,
//      post-expansion-route, challenge-intent) into a mkdtemp feature dir.
//   2. Parse reroute-audit.jsonl to discover what the operator did and when.
//   3. Replay the operator reroute via appendRouteOverrideToFeatureDir.
//   4. Run the real route writer (writeExpandedRouteCarryingOverrides) to
//      simulate the post-expansion write that runs after the reroute.
//   5. Read the recorded stage model via readRecordedStageModel and compare
//      to expected.json.
//
// Before the fix, step 4 overwrote .post-expansion-route.json with a bare
// writeFileSync that discarded the operator override, and apply's reader
// returned the top-level .coder (haiku) instead of stageRoutes.coder.executed.
// After the fix, the operator override is carried forward and the correct
// model is read.
//
// Fixture provenance: synthetic but representative — the actual HOK-3801
// artifact contents between 22:47:21 and 22:47:43 were not captured.
// See tests/fixtures/incident-replay/real/hok3811-reroute-dropped-at-handoff/README.md.

import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { describe, it } from 'node:test';
import {
  writeExpandedRouteCarryingOverrides,
  readRecordedStageModel,
  appendRouteOverrideToFeatureDir,
} from './route-artifact.ts';
import type { WorkflowRouteDecision } from './workflow-router.ts';

const __filename = fileURLToPath(import.meta.url);
const REPO_DIR = join(dirname(__filename), '..', '..');
const FIXTURE_DIR = join(
  REPO_DIR,
  'tests',
  'fixtures',
  'incident-replay',
  'real',
  'hok3811-reroute-dropped-at-handoff',
);

interface RerouteAuditEntry {
  at: string;
  action: string;
  phase?: string;
  from?: string | null;
  to?: string;
  source?: string;
  reason?: string;
}

interface Expected {
  launchedCoder: string;
  handoffOverridesAppended: number;
  notes?: string;
}

function readJsonFixture<T = unknown>(name: string): T {
  const p = join(FIXTURE_DIR, name);
  return JSON.parse(readFileSync(p, 'utf-8')) as T;
}

function readAuditLog(): RerouteAuditEntry[] {
  const p = join(FIXTURE_DIR, 'reroute-audit.jsonl');
  return readFileSync(p, 'utf-8')
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as RerouteAuditEntry);
}

function copyFixtureFile(name: string, destDir: string, destName = name): void {
  const src = join(FIXTURE_DIR, name);
  const dest = join(destDir, destName);
  copyFileSync(src, dest);
}

/** Reconstruct the fresh Hokusai decision recorded in post-expansion-route.json. */
function freshDecisionFromPostExpansion(): WorkflowRouteDecision {
  const post = readJsonFixture<{
    planner: string;
    coder: string;
    reviewer: string;
    planDepth?: 'light' | 'medium' | 'deep';
    codeDepth?: 'light' | 'medium' | 'deep';
    reviewMode?: 'static' | 'standard' | 'extended';
    reviewRecommended?: 'static' | 'standard' | 'extended';
  }>('post-expansion-route.json');
  return {
    planner: post.planner,
    coder: post.coder,
    reviewer: post.reviewer,
    planDepth: post.planDepth ?? 'medium',
    codeDepth: post.codeDepth ?? 'medium',
    reviewRecommended: post.reviewRecommended ?? post.reviewMode ?? 'static',
    expectedSuccess: 0.75,
    expectedCostPlan: 0.5,
    expectedCostCode: 1.2,
    expectedCostReview: 0.3,
    confidence: 0.72,
    reasoning: [],
    signals: {
      taskType: 'feature',
      promptLength: 'medium',
      complexityScore: 0.4,
      fileTypes: [],
      riskScore: 0.2,
    },
  };
}

describe('HOK-3811 incident replay (HOK-3801, 2026-12-30): operator reroute during planning', () => {
  it('fixture files are all present', () => {
    for (const name of [
      'README.md',
      'reroute-audit.jsonl',
      'routing-complete.json',
      'phase-config.json',
      'challenge-intent.json',
      'post-expansion-route.json',
      'expected.json',
    ]) {
      assert.ok(
        existsSync(join(FIXTURE_DIR, name)),
        `missing fixture file: ${name}`,
      );
    }
  });

  it('REQ-F9: replaying the incident from fixture files yields the expected launched coder', async () => {
    const expected = readJsonFixture<Expected>('expected.json');
    const audit = readAuditLog();
    const rerouteEntry = audit.find(
      (e) => e.action === 'reroute-task' && e.phase === 'coding' && e.source === 'operator',
    );
    assert.ok(rerouteEntry, 'expected an operator reroute for coding in the audit log');
    assert.ok(rerouteEntry.to, 'operator reroute must have a target model');

    const d = mkdtempSync(join(tmpdir(), 'hok3811-replay-fixture-'));
    try {
      // T=22:40:00: Seed the feature dir with the bootstrap fixtures.
      copyFixtureFile('routing-complete.json', d, '.routing-complete');
      copyFixtureFile('routing-complete.json', d, '.initial-route.json');
      copyFixtureFile('phase-config.json', d, '.phase-config.json');
      copyFixtureFile('challenge-intent.json', d, 'challenge-intent.json');

      // T=22:47:21.964: Operator reroutes coder to claude-sonnet-5-5.
      await appendRouteOverrideToFeatureDir(d, 'coder', rerouteEntry.to, {
        source: 'operator',
        reason: rerouteEntry.reason ?? 'operator_force_reroute',
        ...(typeof rerouteEntry.from === 'string' ? { from: rerouteEntry.from } : {}),
      });

      // T=22:47:46: Route writer runs — must carry the operator override forward.
      // Before the fix: bare writeFileSync discarded the override.
      // After the fix: writeExpandedRouteCarryingOverrides preserves it.
      const freshDecision = freshDecisionFromPostExpansion();
      await writeExpandedRouteCarryingOverrides(d, freshDecision);

      // T=22:47:50: apply reads the executed model via the route-record reader.
      const record = readRecordedStageModel(d, 'coder');
      assert.ok(record, 'route record must exist after expansion');
      assert.equal(
        record.model,
        expected.launchedCoder,
        `expected launched coder ${expected.launchedCoder}, got ${record.model} — this is the HOK-3801 regression`,
      );
      assert.equal(record.source, 'post-expansion');

      // The post-expansion route keeps Hokusai's recommendation at top level and
      // the operator override in the record, so a drop is never silent.
      const artifactRaw = readFileSync(join(d, '.post-expansion-route.json'), 'utf-8');
      const artifact = JSON.parse(artifactRaw) as {
        coder: string;
        stageRoutes?: { coder?: { executed: string; overrides: Array<{ source: string }> } };
      };
      assert.equal(artifact.coder, freshDecision.coder, 'top-level .coder keeps Hokusai answer');
      assert.equal(
        artifact.stageRoutes?.coder?.executed,
        expected.launchedCoder,
        'executed reflects the operator reroute',
      );
      const ops = artifact.stageRoutes?.coder?.overrides ?? [];
      assert.ok(
        ops.some((o) => o.source === 'operator'),
        'operator override must be in stageRoutes.coder.overrides',
      );
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });

  it('negative sub-case: replay WITHOUT the reroute → launched coder is Hokusai answer (fixture discriminates)', async () => {
    const expectedNegative = readJsonFixture<{ coder: string }>('post-expansion-route.json').coder;

    const d = mkdtempSync(join(tmpdir(), 'hok3811-replay-neg-'));
    try {
      copyFixtureFile('routing-complete.json', d, '.routing-complete');
      copyFixtureFile('routing-complete.json', d, '.initial-route.json');
      copyFixtureFile('phase-config.json', d, '.phase-config.json');
      copyFixtureFile('challenge-intent.json', d, 'challenge-intent.json');

      // Intentionally skip the reroute step.
      const freshDecision = freshDecisionFromPostExpansion();
      await writeExpandedRouteCarryingOverrides(d, freshDecision);

      const record = readRecordedStageModel(d, 'coder');
      assert.ok(record, 'route record must exist');
      assert.equal(
        record.model,
        expectedNegative,
        `without a reroute, coding should launch on Hokusai's ${expectedNegative}`,
      );
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });
});
