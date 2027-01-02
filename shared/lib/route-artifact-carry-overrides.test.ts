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

function minDecision(overrides: Partial<WorkflowRouteDecision> = {}): WorkflowRouteDecision {
  return {
    planner: 'claude-haiku-3-5',
    coder: 'claude-haiku-3-5',
    reviewer: 'claude-haiku-3-5',
    planDepth: 'light',
    codeDepth: 'medium',
    reviewRecommended: 'static',
    expectedSuccess: 0.8,
    expectedCostPlan: 0.1,
    expectedCostCode: 0.2,
    expectedCostReview: 0.1,
    confidence: 0.7,
    reasoning: [],
    signals: {
      taskType: 'feature',
      promptLength: 'medium',
      complexityScore: 0.5,
      fileTypes: [],
      riskScore: 0.2,
    },
    ...overrides,
  };
}

function mkFeatureDir(): string {
  return mkdtempSync(join(tmpdir(), 'hok3811-'));
}

function readJson(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path, 'utf-8')) as Record<string, unknown>;
}

/** Minimal valid stageRoutes object with all three roles. */
function stageRoutes(coderExecuted: string, coderOverrides: unknown[] = [], plannerExecuted = 'p', reviewerExecuted = 'r') {
  return {
    planner: { executed: plannerExecuted, overrides: [] },
    coder: { executed: coderExecuted, overrides: coderOverrides },
    reviewer: { executed: reviewerExecuted, overrides: [] },
  };
}

describe('writeExpandedRouteCarryingOverrides and readRecordedStageModel (HOK-3811)', () => {
  it('REQ-F3 (operator-only carry): carries operator overrides from .initial-route.json and .post-expansion-route.json, de-duped', async () => {
    const d = mkFeatureDir();
    try {
      const M_hok1 = 'claude-haiku-3-5';
      const M_hok2 = 'claude-sonnet-4-6';
      const M_op1 = 'claude-sonnet-5-5';
      const M_op2 = 'claude-opus-5-5';
      const t1 = '2027-01-01T00:00:00.000Z';
      const t2 = '2027-01-01T00:01:00.000Z';
      const overrideA = { source: 'operator', from: M_hok1, to: M_op1, reason: 'workspace_model_selector', at: t1 };
      const overrideB = { source: 'operator', from: M_op1, to: M_op2, reason: 'operator_reroute', at: t2 };

      // .initial-route.json has override A (t1)
      writeFileSync(join(d, '.initial-route.json'), JSON.stringify({
        coder: M_hok1,
        stageRoutes: stageRoutes(M_op1, [overrideA]),
      }));

      // .post-expansion-route.json has override A (dup) and B (t2)
      writeFileSync(join(d, '.post-expansion-route.json'), JSON.stringify({
        coder: M_hok1,
        stageRoutes: stageRoutes(M_op2, [overrideA, overrideB]),
      }));

      await writeExpandedRouteCarryingOverrides(d, minDecision({ coder: M_hok2 }));

      const artifact = readJson(join(d, '.post-expansion-route.json'));
      const coder = (artifact.stageRoutes as { coder: { executed: string; overrides: unknown[] } }).coder;
      assert.equal(coder.executed, M_op2, 'executed should be last operator choice');
      assert.equal(coder.overrides.length, 2, 'should de-dup overrides to exactly 2');
      assert.equal(artifact.coder, M_hok2, 'top-level coder should be fresh hokusai decision');
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });

  it('HOK-3687 non-regression: escalation override is NOT carried forward', async () => {
    const d = mkFeatureDir();
    try {
      writeFileSync(join(d, '.initial-route.json'), JSON.stringify({
        coder: 'claude-haiku-3-5',
        stageRoutes: stageRoutes('claude-opus-5-5', [
          { source: 'escalation', from: 'claude-haiku-3-5', to: 'claude-opus-5-5', reason: 'blast_radius', at: '2027-01-01T00:00:00.000Z' },
        ]),
      }));

      await writeExpandedRouteCarryingOverrides(d, minDecision({ coder: 'claude-sonnet-4-6' }));

      const artifact = readJson(join(d, '.post-expansion-route.json'));
      const coder = (artifact.stageRoutes as { coder: { executed: string; overrides: unknown[] } }).coder;
      assert.equal(coder.executed, 'claude-sonnet-4-6', 'escalation not carried; fresh hokusai wins');
      assert.equal(coder.overrides.length, 0, 'no overrides carried');
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });

  it('REQ-F2 timing (i): operator override written before route writer is carried forward', async () => {
    const d = mkFeatureDir();
    try {
      writeFileSync(join(d, '.initial-route.json'), JSON.stringify({
        coder: 'claude-haiku-3-5',
        stageRoutes: stageRoutes('claude-haiku-3-5'),
      }));
      await appendRouteOverrideToFeatureDir(d, 'coder', 'claude-sonnet-5-5', {
        source: 'operator',
        reason: 'operator_reroute',
      });
      await writeExpandedRouteCarryingOverrides(d, minDecision({ coder: 'gpt-5.4' }));

      const artifact = readJson(join(d, '.post-expansion-route.json'));
      const coder = (artifact.stageRoutes as { coder: { executed: string; overrides: unknown[] } }).coder;
      assert.equal(coder.executed, 'claude-sonnet-5-5');
      assert.equal(coder.overrides.length, 1);
      assert.equal((coder.overrides[0] as { source: string }).source, 'operator');
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });

  it('REQ-F2 timing (iii): operator override after writer run is in final artifact', async () => {
    const d = mkFeatureDir();
    try {
      await writeExpandedRouteCarryingOverrides(d, minDecision({ coder: 'claude-haiku-3-5' }));
      await appendRouteOverrideToFeatureDir(d, 'coder', 'claude-sonnet-5-5', {
        source: 'operator',
        reason: 'operator_reroute',
      });

      const artifact = readJson(join(d, '.post-expansion-route.json'));
      const coder = (artifact.stageRoutes as { coder: { executed: string; overrides: unknown[] } }).coder;
      assert.equal(coder.executed, 'claude-sonnet-5-5');
      assert.equal(coder.overrides.length, 1);
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });

  it('no prior artifacts — artifact equals fresh decision with empty overrides', async () => {
    const d = mkFeatureDir();
    try {
      await writeExpandedRouteCarryingOverrides(d, minDecision({ coder: 'claude-sonnet-4-6' }));

      const artifact = readJson(join(d, '.post-expansion-route.json'));
      const coder = (artifact.stageRoutes as { coder: { executed: string; overrides: unknown[] } }).coder;
      assert.equal(coder.executed, 'claude-sonnet-4-6');
      assert.equal(coder.overrides.length, 0);
      assert.equal(artifact.coder, 'claude-sonnet-4-6');
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });

  it('carried-forward override preserves its original `at` timestamp across writes', async () => {
    // Regression concern: if appendStageOverride regenerated `at`, the de-dup
    // key would shift across successive writes, re-adding the "same" override
    // every pass. `materializeOverride` uses `at ?? new Date().toISOString()`,
    // so a preserved `at` must survive.  Assert that invariant here.
    const d = mkFeatureDir();
    try {
      const originalAt = '2027-01-01T00:00:42.123Z';
      writeFileSync(join(d, '.initial-route.json'), JSON.stringify({
        coder: 'claude-haiku-3-5',
        stageRoutes: stageRoutes('claude-sonnet-5-5', [
          {
            source: 'operator',
            from: 'claude-haiku-3-5',
            to: 'claude-sonnet-5-5',
            reason: 'operator_reroute',
            at: originalAt,
          },
        ]),
      }));

      // First write.
      await writeExpandedRouteCarryingOverrides(d, minDecision({ coder: 'claude-haiku-3-5' }));
      const firstArtifact = readJson(join(d, '.post-expansion-route.json'));
      const firstCoder = (firstArtifact.stageRoutes as { coder: { overrides: Array<{ at: string }> } }).coder;
      assert.equal(firstCoder.overrides.length, 1);
      assert.equal(firstCoder.overrides[0].at, originalAt,
        'first write must preserve the original at timestamp');

      // Second write: if `at` were regenerated, the de-dup key would change
      // and the override would re-appear.  We assert it remains exactly one
      // entry with the same `at`.
      await writeExpandedRouteCarryingOverrides(d, minDecision({ coder: 'claude-opus-5-5' }));
      const secondArtifact = readJson(join(d, '.post-expansion-route.json'));
      const secondCoder = (secondArtifact.stageRoutes as { coder: { overrides: Array<{ at: string }> } }).coder;
      assert.equal(secondCoder.overrides.length, 1,
        'second write must not duplicate the carried-forward override (de-dup key depends on preserved at)');
      assert.equal(secondCoder.overrides[0].at, originalAt,
        'second write must still carry the original at timestamp');
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });

  it('REQ-F6: workspace-selector override in .initial-route.json is carried forward', async () => {
    const d = mkFeatureDir();
    try {
      writeFileSync(join(d, '.initial-route.json'), JSON.stringify({
        coder: 'claude-haiku-3-5',
        stageRoutes: stageRoutes('gpt-5.4', [
          { source: 'operator', from: 'claude-haiku-3-5', to: 'gpt-5.4', reason: 'workspace_model_selector', at: '2027-01-01T00:00:00.000Z' },
        ]),
      }));

      await writeExpandedRouteCarryingOverrides(d, minDecision({ coder: 'claude-haiku-3-5' }));

      const artifact = readJson(join(d, '.post-expansion-route.json'));
      const coder = (artifact.stageRoutes as { coder: { executed: string; overrides: unknown[] } }).coder;
      assert.equal(coder.executed, 'gpt-5.4');
      assert.equal(coder.overrides.length, 1);
      assert.equal((coder.overrides[0] as { reason: string }).reason, 'workspace_model_selector');
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });

  describe('readRecordedStageModel', () => {
    it('returns model from .post-expansion-route.json when present', () => {
      const d = mkFeatureDir();
      try {
        writeFileSync(join(d, '.post-expansion-route.json'), JSON.stringify({
          coder: 'claude-haiku-3-5',
          stageRoutes: stageRoutes('claude-sonnet-5-5'),
        }));
        const result = readRecordedStageModel(d, 'coder');
        assert.ok(result);
        assert.equal(result.model, 'claude-sonnet-5-5');
        assert.equal(result.source, 'post-expansion');
      } finally {
        rmSync(d, { recursive: true, force: true });
      }
    });

    it('falls back to .initial-route.json when post-expansion absent', () => {
      const d = mkFeatureDir();
      try {
        writeFileSync(join(d, '.initial-route.json'), JSON.stringify({
          coder: 'claude-haiku-3-5',
          stageRoutes: stageRoutes('claude-opus-5-5'),
        }));
        const result = readRecordedStageModel(d, 'coder');
        assert.ok(result);
        assert.equal(result.model, 'claude-opus-5-5');
        assert.equal(result.source, 'initial');
      } finally {
        rmSync(d, { recursive: true, force: true });
      }
    });

    it('returns null when no stageRoutes in either artifact (pre-HOK-3363)', () => {
      const d = mkFeatureDir();
      try {
        writeFileSync(join(d, '.post-expansion-route.json'), JSON.stringify({
          coder: 'claude-haiku-3-5',
          planner: 'claude-haiku-3-5',
        }));
        const result = readRecordedStageModel(d, 'coder');
        assert.equal(result, null);
      } finally {
        rmSync(d, { recursive: true, force: true });
      }
    });

    it('throws when executed is empty string but overrides non-empty (inconsistent record)', () => {
      const d = mkFeatureDir();
      try {
        // parseStageRouteRecord accepts executed="" (it only rejects non-string),
        // so this artifact parses successfully but is inconsistent: overrides
        // were recorded yet the executed model was cleared.  readRecordedStageModel
        // must throw rather than silently fall through.
        writeFileSync(join(d, '.post-expansion-route.json'), JSON.stringify({
          coder: 'claude-haiku-3-5',
          stageRoutes: {
            planner: { executed: 'p', overrides: [] },
            coder: {
              executed: '',
              overrides: [
                { source: 'operator', from: 'a', to: 'b', reason: 'r', at: '2027-01-01T00:00:00.000Z' },
              ],
            },
            reviewer: { executed: 'r', overrides: [] },
          },
        }));
        assert.throws(
          () => readRecordedStageModel(d, 'coder'),
          /has overrides but no executed model/,
          'expected readRecordedStageModel to throw for inconsistent record',
        );
      } finally {
        rmSync(d, { recursive: true, force: true });
      }
    });

    it('returns null when executed absent AND no overrides (parseStageRouteRecord rejects missing executed)', () => {
      const d = mkFeatureDir();
      try {
        // Without executed as a string, parseStageRouteRecord returns null,
        // which makes parseStageRoutes return null, and readRecordedStageModel
        // skips to the next candidate / returns null.  Distinct code path
        // from the throw case above.
        writeFileSync(join(d, '.post-expansion-route.json'), JSON.stringify({
          coder: 'claude-haiku-3-5',
          stageRoutes: {
            planner: { executed: 'p', overrides: [] },
            coder: { overrides: [] },
            reviewer: { executed: 'r', overrides: [] },
          },
        }));
        const result = readRecordedStageModel(d, 'coder');
        assert.equal(result, null);
      } finally {
        rmSync(d, { recursive: true, force: true });
      }
    });

    it('returns null when no artifacts present', () => {
      const d = mkFeatureDir();
      try {
        const result = readRecordedStageModel(d, 'coder');
        assert.equal(result, null);
      } finally {
        rmSync(d, { recursive: true, force: true });
      }
    });
  });
});
