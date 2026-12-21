/**
 * HOK-3749 replay driver: run the 2026-12-18 mill-behind-base incident
 * (`tests/fixtures/incident-replay/real/hok3749-mill-behind-base`) through
 * the real `evaluateInvariants`, once as recorded and once after the restart
 * that caught `millCodeSha` up. Shared by the focused replay unit test and
 * the incident-replay harness.
 */
import { readFileSync } from 'node:fs';
import { createEmptyCache, evaluateInvariants, type InvariantViolation } from '../../shared/lib/state-invariants.ts';
import { buildWorkflowState } from './task-builder.ts';

export interface MillCodeIncidentFixture {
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

export interface MillCodeReplayResult {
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

export function replayMillCodeIncident(path: string): MillCodeReplayResult {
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
export function millCodeReplayFailure(result: MillCodeReplayResult): string | null {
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
