/**
 * HOK-3749 incident replay (2026-12-18): the mill ran at 61734f91 while
 * origin/auto/integration was at df744964, 14 commits ahead on mill code.
 * Before the fix nothing recorded the mill's code SHA and nothing raised the
 * gap. The replay drives the real commit range through I11.
 */
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createEmptyCache, evaluateInvariants, type InvariantViolation } from './state-invariants.ts';
import { buildWorkflowState } from '../../tests/lib/task-builder.ts';

const fixturePath = join(
  dirname(fileURLToPath(import.meta.url)),
  '../../tests/fixtures/incident-replay/real/hok3749-mill-behind-base/incident.json',
);

// ── Replay driver (HOK-3749) ─────────────────────────────────────────────────

interface MillCodeIncidentFixture {
  schemaVersion: 'mill-code-currency-incident/1';
  run: { runEpoch: string; millCodeSha: string; baseBranch: string };
  origin: { baseSha: string };
  installHeadSha: string;
  commitsSinceMillCode: Array<{ sha: string; files: string[] }>;
  oracle: {
    signature: string;
    findingCount: number;
    afterRestart: { runEpoch: string; millCodeSha: string; findingCount: number };
  };
}

interface MillCodeReplayResult {
  fixture: MillCodeIncidentFixture;
  /** I11 findings on the recorded run, tick 1 and tick 2. */
  recorded: InvariantViolation[][];
  /** Times the recorded signature was seen after tick 2 (dedup evidence). */
  timesSeen: number;
  /** I11 findings after the restart. */
  afterRestart: InvariantViolation[];
  /** Whether the recorded signature was dropped from the cache after restart. */
  signatureCleared: boolean;
}

function i11(violations: InvariantViolation[]): InvariantViolation[] {
  return violations.filter((v) => v.invariantId === 'I11-mill-code-behind-base');
}

function replayMillCodeIncident(path: string): MillCodeReplayResult {
  const fixture = JSON.parse(readFileSync(path, 'utf8')) as MillCodeIncidentFixture;
  if (fixture.schemaVersion !== 'mill-code-currency-incident/1') {
    throw new Error(`unexpected schemaVersion: ${String(fixture.schemaVersion)}`);
  }
  const base = {
    taskProgress: new Map(),
    prs: [],
    taskViews: new Map(),
    liveStates: new Map(),
    conditionSidecars: [],
    retrySentinels: [],
    waitingOnByTaskId: new Map(),
    stateInspection: {
      worktreeHeadsByTaskId: new Map(),
      operatorEventSeqByTaskId: new Map(),
      prHeadByNumber: new Map(),
      prNumberByTaskId: new Map(),
      nowMs: Date.parse('2026-12-18T19:32:42Z'),
    },
  };
  const runState = (runEpoch: string, millCodeSha: string) =>
    buildWorkflowState({}, { topLevel: { runEpoch, millCodeSha } });
  const millCode = (installHeadSha: string, commits: MillCodeIncidentFixture['commitsSinceMillCode']) => ({
    baseBranch: fixture.run.baseBranch,
    originBaseSha: fixture.origin.baseSha,
    installHeadSha,
    installIsMilledRepo: true,
    commitsSinceMillCode: commits,
  });

  const recordedState = runState(fixture.run.runEpoch, fixture.run.millCodeSha);
  const recordedMill = millCode(fixture.installHeadSha, fixture.commitsSinceMillCode);
  const tick1 = evaluateInvariants({ ...base, state: recordedState, millCode: recordedMill, cache: createEmptyCache() });
  const tick2 = evaluateInvariants({ ...base, state: recordedState, millCode: recordedMill, cache: tick1.nextCache });

  // After the restart the new run records the caught-up SHA; the range is empty.
  const restart = fixture.oracle.afterRestart;
  const restarted = evaluateInvariants({
    ...base,
    state: runState(restart.runEpoch, restart.millCodeSha),
    millCode: millCode(restart.millCodeSha, []),
    cache: tick2.nextCache,
  });

  return {
    fixture,
    recorded: [i11(tick1.violations), i11(tick2.violations)],
    timesSeen: tick2.nextCache.signatures[fixture.oracle.signature]?.timesSeen ?? 0,
    afterRestart: i11(restarted.violations),
    signatureCleared: !(fixture.oracle.signature in restarted.nextCache.signatures),
  };
}

/** The fixture oracle; returns a failure reason, or null when it holds. */
function millCodeReplayFailure(result: MillCodeReplayResult): string | null {
  const { oracle } = result.fixture;
  for (const [tick, found] of result.recorded.entries()) {
    if (found.length !== oracle.findingCount) return `tick ${tick + 1}: expected ${oracle.findingCount} I11 finding(s), got ${found.length}`;
    if (found[0]?.signature !== oracle.signature) return `tick ${tick + 1}: signature ${found[0]?.signature} != ${oracle.signature}`;
  }
  if (result.timesSeen !== 2) return `signature not stable across ticks (timesSeen=${result.timesSeen})`;
  if (result.afterRestart.length !== oracle.afterRestart.findingCount) {
    return `after restart: expected ${oracle.afterRestart.findingCount} I11 finding(s), got ${result.afterRestart.length}`;
  }
  if (!result.signatureCleared) return 'after restart: the recorded signature was not cleared';
  return null;
}

// ── Tests ────────────────────────────────────────────────────────────────────

describe('HOK-3749 incident replay — mill behind its base', () => {
  it('raises exactly one I11 finding with a stable signature, and none after the restart', () => {
    // protects: I11 not firing on mill-behind-base, or firing multiple times; signature not stable across ticks; signature cleared prematurely after restart
    const result = replayMillCodeIncident(fixturePath);
    assert.equal(millCodeReplayFailure(result), null);
  });

  it('counts only commits that touch wavemill-owned paths', () => {
    // protects: I11 counting unrelated commits or missing mill-code commits; evidence not matching actual range
    const result = replayMillCodeIncident(fixturePath);
    const evidence = result.recorded[0][0]!.evidence;
    const owned = result.fixture.commitsSinceMillCode.filter((c) =>
      c.files.some((f) => /^(tools|shared|dspy\/artifacts|claude|codex)\//.test(f)),
    );
    assert.equal(evidence.commitsSinceMillCount, owned.length);
    assert.ok(owned.length > 0);
    assert.match(String(evidence.action), /^restart the mill: \d+ commits touching mill code since start$/);
  });
});
