// wavemill-test-suite: custom
/**
 * HOK-3177 — incident replay harness test suite.
 *
 * Runs in the custom suite (`tests/run-custom-tests.sh`). Fails loud on
 * any fixture that does not converge within its tick budget.
 *
 * Uses the custom harness `process.exit(1)` style; each fixture is a
 * table-driven subtest. Every fixture is driven by the real recovery loop
 * (HOK-3185). The `--mode=legacy` simulator was retired in HOK-3235.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  INCIDENT_REPLAY_FAULTS,
  runFixture,
  runRealFixture,
  type IncidentReplayFault,
} from './incident-replay-harness.ts';
import { loadIncidentFixture } from './incident-fixture-converter.ts';
import { classifyArmFault } from './arm-failure-taxonomy.ts';
import { buildBudgetExhaustions } from './stage-eval-evidence.ts';
import { isLaunchableIssue, type LaunchableIssueCandidate } from './workflow-classifier.ts';
import { emitBacklogRecord } from './plan-queue-utils.ts';
import { discoverTestSuites } from './test-discovery.ts';
import type { LinearIssue } from './linear.ts';
import { createEmptyCache, evaluateInvariants, type InvariantViolation } from './state-invariants.ts';
import { buildWorkflowState } from '../../tests/lib/task-builder.ts';

// ── HOK-3749 replay driver (local copy; source of truth is state-invariants.hok3749-replay.test.ts) ──

interface _MillCodeIncidentFixture {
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

interface _MillCodeReplayResult {
  fixture: _MillCodeIncidentFixture;
  recorded: InvariantViolation[][];
  timesSeen: number;
  afterRestart: InvariantViolation[];
  signatureCleared: boolean;
}

function _i11(violations: InvariantViolation[]): InvariantViolation[] {
  return violations.filter((v) => v.invariantId === 'I11-mill-code-behind-base');
}

function replayMillCodeIncident(path: string): _MillCodeReplayResult {
  const fixture = JSON.parse(readFileSync(path, 'utf8')) as _MillCodeIncidentFixture;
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
  const millCodeFacts = (installHeadSha: string, commits: _MillCodeIncidentFixture['commitsSinceMillCode']) => ({
    baseBranch: fixture.run.baseBranch,
    originBaseSha: fixture.origin.baseSha,
    installHeadSha,
    installIsMilledRepo: true,
    commitsSinceMillCode: commits,
  });
  const recordedState = runState(fixture.run.runEpoch, fixture.run.millCodeSha);
  const recordedMill = millCodeFacts(fixture.installHeadSha, fixture.commitsSinceMillCode);
  const tick1 = evaluateInvariants({ ...base, state: recordedState, millCode: recordedMill, cache: createEmptyCache() });
  const tick2 = evaluateInvariants({ ...base, state: recordedState, millCode: recordedMill, cache: tick1.nextCache });
  const restart = fixture.oracle.afterRestart;
  const restarted = evaluateInvariants({
    ...base,
    state: runState(restart.runEpoch, restart.millCodeSha),
    millCode: millCodeFacts(restart.millCodeSha, []),
    cache: tick2.nextCache,
  });
  return {
    fixture,
    recorded: [_i11(tick1.violations), _i11(tick2.violations)],
    timesSeen: tick2.nextCache.signatures[fixture.oracle.signature]?.timesSeen ?? 0,
    afterRestart: _i11(restarted.violations),
    signatureCleared: !(fixture.oracle.signature in restarted.nextCache.signatures),
  };
}

function millCodeReplayFailure(result: _MillCodeReplayResult): string | null {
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

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
// Test lives in shared/lib/; fixtures live in tests/fixtures/incident-replay/.
const FIXTURES_DIR = resolve(__dirname, '..', '..', 'tests', 'fixtures', 'incident-replay');
const REAL_FIXTURES_DIR = join(FIXTURES_DIR, 'real');
const JOURNEYS_DIR = resolve(__dirname, '..', '..', 'tests', 'journeys');
const MIN_REAL_FIXTURES = 15;

interface SubtestFailure {
  fixture: string;
  reason: string;
}

function listFixtures(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const entries: string[] = [];
  for (const name of readdirSync(dir)) {
    const abs = join(dir, name);
    if (!statSync(abs).isFile()) continue;
    if (!name.endsWith('.json')) continue;
    entries.push(abs);
  }
  return entries.sort();
}

/** Use test discovery as the authoritative journey registry (HOK-3689). */
function registeredJourneys(): Set<string> {
  const repoDir = resolve(__dirname, '..', '..');
  const suites = discoverTestSuites(repoDir);
  // IDs are journeys/<name>.journey.sh; strip to match fixture.journey values.
  return new Set(suites.journeys.map((id) => id.replace(/^journeys\//, '').replace(/\.journey\.sh$/, '')));
}

function journeyRegistrationError(journey: string, registered: ReadonlySet<string>): string | null {
  return registered.has(journey) ? null : `journey is not registered in test discovery: ${journey}`;
}

async function main(): Promise<void> {
  const registered = registeredJourneys();
  // Regression check: a fixture cannot be accepted merely because a matching
  // file exists; an absent runner registration must fail the guard.
  if (!journeyRegistrationError('__unregistered_incident_fixture_journey__', registered)) {
    throw new Error('journey registration regression guard accepted an unregistered journey');
  }
  const syntheticFixtures = listFixtures(FIXTURES_DIR);
  if (syntheticFixtures.length === 0) {
    console.error(`[incident-replay-harness] no fixtures found under ${FIXTURES_DIR}`);
    process.exit(1);
  }

  const faultsCovered = new Set<IncidentReplayFault>();
  const failures: SubtestFailure[] = [];
  let passed = 0;
  let runs = 0;

  for (const fixturePath of syntheticFixtures) {
    const label = basename(fixturePath);
    runs += 1;
    try {
      const { fixture, run, assertion } = runFixture(fixturePath);
      if (fixture.fault) faultsCovered.add(fixture.fault);
      // The no-fault control must never trigger recovery.
      const controlReason = fixture.fault === 'control_no_fault' && run.actions?.some((a) => a !== 'skip')
        ? `control fixture triggered recovery: ${run.actions?.join(',')}`
        : undefined;
      if (!assertion.ok || controlReason) {
        const reason = controlReason ?? assertion.reason ?? 'assertion failed';
        failures.push({ fixture: label, reason });
        console.error(`  FAIL  ${label} — ${reason} (ticks=${run.ticks})`);
      } else {
        passed += 1;
        const actions = run.actions ? ` actions=${run.actions.join(',')}` : '';
        console.log(`  PASS  ${label} — outcome=${run.outcome} ticks=${run.ticks}${actions}`);
      }
    } catch (err: unknown) {
      failures.push({ fixture: label, reason: err instanceof Error ? err.message : String(err) });
      console.error(`  FAIL  ${label} — ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // Ensure every production fault class has at least one fixture.
  const expectedFaults = INCIDENT_REPLAY_FAULTS.filter((f) => f !== 'control_no_fault');
  const uncoveredFaults = expectedFaults.filter((f) => !faultsCovered.has(f));
  if (uncoveredFaults.length > 0) {
    console.error(`[incident-replay-harness] missing fixture for faults: ${uncoveredFaults.join(', ')}`);
    process.exit(1);
  }

  // Real fixtures (HOK-3231): drive each through runRealFixture.
  const realFixtures = listFixtures(REAL_FIXTURES_DIR);
  if (realFixtures.length < MIN_REAL_FIXTURES) {
    console.error(`[incident-replay-harness] need ≥ ${MIN_REAL_FIXTURES} real fixtures, found ${realFixtures.length} under ${REAL_FIXTURES_DIR}`);
    process.exit(1);
  }

  const seenClasses = new Set<string>();
  for (const fixturePath of realFixtures) {
    const label = `real/${basename(fixturePath)}`;
    runs += 1;
    try {
      const fixture = loadIncidentFixture(fixturePath);
      if (seenClasses.has(fixture.chain)) {
        failures.push({ fixture: label, reason: `duplicate class ${fixture.chain}` });
        continue;
      }
      seenClasses.add(fixture.chain);
      if (fixture.journey) {
        const journeyPath = join(JOURNEYS_DIR, `${fixture.journey}.journey.sh`);
        if (!existsSync(journeyPath)) {
          failures.push({ fixture: label, reason: `journey file not found: ${journeyPath}` });
          console.error(`  FAIL  ${label} — journey file not found: ${journeyPath}`);
          continue;
        }
        const registrationError = journeyRegistrationError(fixture.journey, registered);
        if (registrationError) {
          failures.push({ fixture: label, reason: registrationError });
          console.error(`  FAIL  ${label} — ${registrationError}`);
          continue;
        }
      } else if (!fixture.journeyNullReason) {
        failures.push({ fixture: label, reason: 'journey:null requires journeyNullReason' });
        console.error(`  FAIL  ${label} — journey:null requires journeyNullReason`);
        continue;
      }
      const result = await runRealFixture(fixturePath);
      if (!result.ok) {
        failures.push({ fixture: label, reason: result.reason ?? 'assertion failed' });
        console.error(`  FAIL  ${label} — ${result.reason ?? 'assertion failed'}`);
      } else {
        passed += 1;
        console.log(`  PASS  ${label} — final=${result.cycle.finalLifecycle} occ=${result.cycle.occurrenceCount}${result.recovery ? ` recovery=${result.recovery.outcome}` : ''}`);
      }
    } catch (err: unknown) {
      failures.push({ fixture: label, reason: err instanceof Error ? err.message : String(err) });
      console.error(`  FAIL  ${label} — ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // HOK-3528: supplemental cleanup-path incident evidence lives in its
  // incident folder so it can coexist with the canonical dirty-cleanup class
  // fixture while still replaying the failure/escalation chain.
  {
    const fixturePath = join(REAL_FIXTURES_DIR, 'hok3528-dirty-reap', 'incident.json');
    if (existsSync(fixturePath)) {
      runs += 1;
      try {
        const fixture = loadIncidentFixture(fixturePath);
        if (fixture.journey !== 'challenger-dirty-handoff-exhaustion') {
          throw new Error(`expected the HOK-3528 fixture to bind challenger-dirty-handoff-exhaustion, got ${fixture.journey ?? 'none'}`);
        }
        if (!registered.has(fixture.journey)) {
          throw new Error(`journey ${fixture.journey} is not registered in discovery`);
        }
        const result = await runRealFixture(fixturePath);
        if (!result.ok || !result.recovery || result.recovery.outcome !== 'escalated') {
          const reason = !result.ok ? result.reason ?? 'assertion failed' : `expected recovery escalation, got ${result.recovery?.outcome ?? 'no recovery result'}`;
          failures.push({ fixture: 'hok3528-dirty-reap/incident.json', reason });
          console.error(`  FAIL  hok3528-dirty-reap/incident.json — ${reason}`);
        } else {
          passed += 1;
          console.log(`  PASS  hok3528-dirty-reap/incident.json — final=${result.cycle.finalLifecycle} recovery=${result.recovery.outcome}`);
        }
      } catch (err: unknown) {
        failures.push({ fixture: 'hok3528-dirty-reap/incident.json', reason: err instanceof Error ? err.message : String(err) });
        console.error(`  FAIL  hok3528-dirty-reap/incident.json — ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  // HOK-3559: supplemental reliability-run evidence for the
  // config_drift_base_branch class. It lives in its incident folder so it
  // coexists with the canonical class fixture (classes are unique per file).
  {
    const label = 'hok3559-config-drift-base-branch/incident.json';
    const fixturePath = join(REAL_FIXTURES_DIR, 'hok3559-config-drift-base-branch', 'incident.json');
    if (existsSync(fixturePath)) {
      runs += 1;
      try {
        const result = await runRealFixture(fixturePath);
        if (!result.ok) {
          failures.push({ fixture: label, reason: result.reason ?? 'assertion failed' });
          console.error(`  FAIL  ${label} — ${result.reason ?? 'assertion failed'}`);
        } else {
          passed += 1;
          console.log(`  PASS  ${label} — final=${result.cycle.finalLifecycle} occ=${result.cycle.occurrenceCount}`);
        }
      } catch (err: unknown) {
        failures.push({ fixture: label, reason: err instanceof Error ? err.message : String(err) });
        console.error(`  FAIL  ${label} — ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  // HOK-3608: the HOK-3600 and HOK-3590 stage-exit incidents were never
  // recorded in .wavemill/incidents/, so their fixtures are hand-built from
  // the Linear timelines. Each lives in its incident folder so it can coexist
  // with the canonical class fixtures (classes are unique per file). The
  // settle-step replay itself runs in the unit suite
  // (shared/lib/stage-exit-settle-incident-replay.test.ts); this block
  // validates the fixture shape and its incident lifecycle oracle.
  for (const dir of ['hok3600-ready-repair-uncommitted-changes', 'hok3590-reviewer-uncommitted-fix-discarded']) {
    const label = `${dir}/incident.json`;
    const fixturePath = join(REAL_FIXTURES_DIR, dir, 'incident.json');
    if (!existsSync(fixturePath)) continue;
    runs += 1;
    try {
      const result = await runRealFixture(fixturePath);
      if (!result.ok) {
        failures.push({ fixture: label, reason: result.reason ?? 'assertion failed' });
        console.error(`  FAIL  ${label} — ${result.reason ?? 'assertion failed'}`);
      } else {
        passed += 1;
        console.log(`  PASS  ${label} — final=${result.cycle.finalLifecycle} occ=${result.cycle.occurrenceCount}`);
      }
    } catch (err: unknown) {
      failures.push({ fixture: label, reason: err instanceof Error ? err.message : String(err) });
      console.error(`  FAIL  ${label} — ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // HOK-3636: each fixture names a focused terminal-cleanup replay in its
  // metadata. Run that test first; it drives the real cleanup classifier and
  // executor path. Then run the fixture through IncidentStore to verify its
  // sanitized incident lifecycle converges as recorded.
  for (const dir of [
    'hok3545-merged-tracked-review-result',
    'hok3480-merged-prerebase-local',
    'hok3605-solo-aborted-closed-pr',
  ]) {
    const label = `${dir}/incident.json`;
    const fixturePath = join(REAL_FIXTURES_DIR, dir, 'incident.json');
    if (!existsSync(fixturePath)) throw new Error(`required HOK-3636 replay fixture missing: ${fixturePath}`);
    runs += 1;
    try {
      const fixture = loadIncidentFixture(fixturePath);
      const cleanupReplay = fixture.incident.metadata.terminalCleanupReplay;
      if (typeof cleanupReplay !== 'string' || !cleanupReplay.trim()) {
        throw new Error(`terminal cleanup fixture ${dir} is missing incident.metadata.terminalCleanupReplay`);
      }
      // The incident fixture selects a focused cleanup replay. This executes
      // the fixture's shape through cleanupTerminalInbox with the production
      // classifier, and asserts archive/reap behavior before the generic
      // IncidentStore lifecycle replay below.
      execFileSync('npx', [
        'tsx', '--test', '--test-name-pattern', cleanupReplay,
        'tests/terminal-inbox-cleanup.replay.test.ts',
      ], { cwd: resolve(__dirname, '..', '..'), encoding: 'utf8', stdio: 'pipe' });
      if (fixture.journey) {
        // Journey runs in CI via the journeys shard job (HOK-3689). Validate registration only.
        const journeyPath = join(JOURNEYS_DIR, `${fixture.journey}.journey.sh`);
        if (!existsSync(journeyPath) || !registered.has(fixture.journey)) throw new Error(`unregistered journey ${fixture.journey}`);
      }
      const result = await runRealFixture(fixturePath);
      if (!result.ok) throw new Error(result.reason ?? 'assertion failed');
      passed += 1;
      console.log(`  PASS  ${label} — final=${result.cycle.finalLifecycle} occ=${result.cycle.occurrenceCount}`);
    } catch (err: unknown) {
      const reason = err instanceof Error ? err.message : String(err);
      failures.push({ fixture: label, reason });
      console.error(`  FAIL  ${label} — ${reason}`);
    }
  }

  // HOK-3517: nested evidence is a supplemental replay for the Codex
  // retirement chooser, whose failure must remain visible to recovery.
  {
    const fixturePath = join(REAL_FIXTURES_DIR, 'hok3517-codex-model-retirement', 'incident.json');
    if (existsSync(fixturePath)) {
      runs += 1;
      try {
        const fixture = loadIncidentFixture(fixturePath);
        if (fixture.journey !== 'codex-model-retirement-prompt') {
          throw new Error(`expected the HOK-3517 fixture to bind its live monitor journey, got ${fixture.journey ?? 'none'}`);
        }
        if (!registered.has(fixture.journey)) {
          throw new Error(`journey ${fixture.journey} is not registered in discovery`);
        }
        const result = await runRealFixture(fixturePath);
        if (!result.ok) throw new Error(result.reason ?? 'assertion failed');
        passed += 1;
        console.log(`  PASS  hok3517-codex-model-retirement/incident.json — final=${result.cycle.finalLifecycle}`);
      } catch (err: unknown) {
        const detail = err instanceof Error ? err.message : String(err);
        failures.push({ fixture: 'hok3517-codex-model-retirement/incident.json', reason: detail });
        console.error(`  FAIL  hok3517-codex-model-retirement/incident.json — ${detail}`);
      }
    }
  }

  // HOK-3745: nested evidence is a supplemental replay for a Codex coding
  // launch that never opens a session (an unrecognized pre-session gate),
  // whose failure must escalate rather than relaunch into the same gate.
  {
    const fixturePath = join(REAL_FIXTURES_DIR, 'hok3745-agent-not-started', 'incident.json');
    if (existsSync(fixturePath)) {
      runs += 1;
      try {
        const fixture = loadIncidentFixture(fixturePath);
        if (fixture.journey !== 'agent-not-started-prompt') {
          throw new Error(`expected the HOK-3745 fixture to bind its live monitor journey, got ${fixture.journey ?? 'none'}`);
        }
        if (!registered.has(fixture.journey)) {
          throw new Error(`journey ${fixture.journey} is not registered in discovery`);
        }
        const result = await runRealFixture(fixturePath);
        if (!result.ok) throw new Error(result.reason ?? 'assertion failed');
        passed += 1;
        console.log(`  PASS  hok3745-agent-not-started/incident.json — final=${result.cycle.finalLifecycle}`);
      } catch (err: unknown) {
        const detail = err instanceof Error ? err.message : String(err);
        failures.push({ fixture: 'hok3745-agent-not-started/incident.json', reason: detail });
        console.error(`  FAIL  hok3745-agent-not-started/incident.json — ${detail}`);
      }
    }
  }

  // HOK-3442/HOK-3746: a never-started coding session (same incident
  // HOK-3745's fixture above detects) replayed with a `coding-exited-without-
  // result` failure block carrying `exitEvidence.sessionStarted: false` — the
  // backstop path for a never-started attempt that still reaches a failed
  // stage result. Convergence here proves the retry/relaunch behaviour; the
  // no-model-fault guarantee itself is asserted directly against
  // `classifyFailure` in failure-policy.fixtures.test.ts, which reads this
  // same fixture file.
  {
    const fixturePath = join(REAL_FIXTURES_DIR, 'hok3442-never-started-coding', 'incident.json');
    if (existsSync(fixturePath)) {
      runs += 1;
      try {
        const fixture = loadIncidentFixture(fixturePath);
        if (fixture.journey !== 'agent-not-started-prompt') {
          throw new Error(`expected the HOK-3442 fixture to bind its live monitor journey, got ${fixture.journey ?? 'none'}`);
        }
        if (!registered.has(fixture.journey)) {
          throw new Error(`journey ${fixture.journey} is not registered in discovery`);
        }
        const result = await runRealFixture(fixturePath);
        if (!result.ok || !result.recovery || result.recovery.outcome !== 'merged') {
          const reason = !result.ok ? result.reason ?? 'assertion failed' : `expected recovery merge, got ${result.recovery?.outcome ?? 'no recovery result'}`;
          throw new Error(reason);
        }
        passed += 1;
        console.log(`  PASS  hok3442-never-started-coding/incident.json — final=${result.cycle.finalLifecycle} recovery=${result.recovery.outcome}`);
      } catch (err: unknown) {
        const detail = err instanceof Error ? err.message : String(err);
        failures.push({ fixture: 'hok3442-never-started-coding/incident.json', reason: detail });
        console.error(`  FAIL  hok3442-never-started-coding/incident.json — ${detail}`);
      }
    }
  }

  // HOK-3591: preserve the no-PR review recovery failure timeline and couple
  // it to the live monitor journey. The generic lifecycle replay alone cannot
  // catch regressions in review_recovery_write_audit or marker reconciliation.
  {
    const fixturePath = join(REAL_FIXTURES_DIR, 'hok3591-review-recovery-no-pr', 'incident.json');
    if (existsSync(fixturePath)) {
      runs += 1;
      try {
        const fixture = loadIncidentFixture(fixturePath);
        if (fixture.journey !== 'review-error-no-pr-recovery') {
          throw new Error(`expected the HOK-3591 fixture to bind its live monitor journey, got ${fixture.journey ?? 'none'}`);
        }
        // Journey runs in CI via the journeys shard job (HOK-3689). Validate registration only.
        if (!registered.has(fixture.journey)) throw new Error(`journey ${fixture.journey} is not registered in discovery`);
        if (!registered.has('review-error-no-pr-recovery-success')) {
          throw new Error('journey review-error-no-pr-recovery-success is not registered in discovery');
        }
        const result = await runRealFixture(fixturePath);
        if (!result.ok || !result.recovery || result.recovery.outcome !== 'escalated') {
          const reason = !result.ok ? result.reason ?? 'assertion failed' : `expected recovery escalation, got ${result.recovery?.outcome ?? 'no recovery result'}`;
          failures.push({ fixture: 'hok3591-review-recovery-no-pr/incident.json', reason });
          console.error(`  FAIL  hok3591-review-recovery-no-pr/incident.json — ${reason}`);
        } else {
          passed += 1;
          console.log(`  PASS  hok3591-review-recovery-no-pr/incident.json — final=${result.cycle.finalLifecycle} recovery=${result.recovery.outcome}`);
        }
      } catch (err: unknown) {
        const detail = err instanceof Error ? err.message : String(err);
        failures.push({ fixture: 'hok3591-review-recovery-no-pr/incident.json', reason: detail });
        console.error(`  FAIL  hok3591-review-recovery-no-pr/incident.json — ${detail}`);
      }
    }
  }

  // HOK-3680: classify once, retry through bounded-retry, delete private
  // counter. The incident fixture records the HOK-3480 cleanup-stuck event
  // (private counter never escalated). The golden journey drives repeated
  // physical-step failures through bounded_retry_increment → exhaustion →
  // operator attention, confirming no "Cleanup retry budget exhausted" string.
  {
    const fixturePath = join(REAL_FIXTURES_DIR, 'hok3680-cleanup-private-budget', 'incident.json');
    if (existsSync(fixturePath)) {
      runs += 1;
      try {
        const fixture = loadIncidentFixture(fixturePath);
        if (!fixture.journey) {
          throw new Error('HOK-3680 fixture must bind its golden journey');
        }
        const journeyPath = join(JOURNEYS_DIR, `${fixture.journey}.journey.sh`);
        if (!existsSync(journeyPath) || !registered.has(fixture.journey)) {
          throw new Error(`unregistered journey ${fixture.journey}`);
        }
        // Journey runs in CI via the journeys shard job (HOK-3689).
        const result = await runRealFixture(fixturePath);
        if (!result.ok) throw new Error(result.reason ?? 'assertion failed');
        passed += 1;
        console.log(`  PASS  hok3680-cleanup-private-budget/incident.json — final=${result.cycle.finalLifecycle} occ=${result.cycle.occurrenceCount}`);
      } catch (err: unknown) {
        const detail = err instanceof Error ? err.message : String(err);
        failures.push({ fixture: 'hok3680-cleanup-private-budget/incident.json', reason: detail });
        console.error(`  FAIL  hok3680-cleanup-private-budget/incident.json — ${detail}`);
      }
    }
  }

  // HOK-3715: the golden journey review-no-usable-verdict flaked when
  // sed|grep-qF raced on SIGPIPE under set -o pipefail. The fix adds shared
  // journey_mill_logged / journey_mill_log in harness.sh. The incident fixture
  // captures the CI evidence from run 50082384782 and binds the journey.
  {
    const label = 'hok3715-journey-log-sigpipe/incident.json';
    const fixturePath = join(REAL_FIXTURES_DIR, 'hok3715-journey-log-sigpipe', 'incident.json');
    if (existsSync(fixturePath)) {
      runs += 1;
      try {
        const fixture = loadIncidentFixture(fixturePath);
        if (fixture.journey !== 'review-no-usable-verdict') {
          throw new Error(`expected HOK-3715 fixture to bind review-no-usable-verdict, got ${fixture.journey ?? 'none'}`);
        }
        if (!registered.has(fixture.journey)) {
          throw new Error(`journey ${fixture.journey} is not registered in discovery`);
        }
        // Journey runs in CI via the journeys shard job (HOK-3689).
        const result = await runRealFixture(fixturePath);
        if (!result.ok) {
          failures.push({ fixture: label, reason: result.reason ?? 'assertion failed' });
          console.error(`  FAIL  ${label} — ${result.reason ?? 'assertion failed'}`);
        } else {
          passed += 1;
          console.log(`  PASS  ${label} — final=${result.cycle.finalLifecycle} occ=${result.cycle.occurrenceCount}`);
        }
      } catch (err: unknown) {
        const detail = err instanceof Error ? err.message : String(err);
        failures.push({ fixture: label, reason: detail });
        console.error(`  FAIL  ${label} — ${detail}`);
      }
    }
  }

  // HOK-3517: the incident timeline captures lifecycle evidence; the journey
  // `codex-model-retirement-prompt` now runs in CI via the journeys shard job
  // (HOK-3689) and is validated through the registration check above.

  // HOK-3528: aborted-challenge-cleanup.test.sh runs the fixture in the shell
  // suite (HOK-3689). The replay block above (HOK-3528) also validates the
  // fixture's bound journey against test discovery so REQ-F7 catches a stray
  // journey rename.

  // HOK-3382: the hung-harness replay must retry through the controller,
  // attribute the failure to the harness, and never write a model-fault row.
  {
    runs += 1;
    const hungPath = join(FIXTURES_DIR, 'native-harness-hang.json');
    try {
      const { fixture, run, assertion } = runFixture(hungPath);
      const hold = fixture.failure?.harnessHold;
      const faultClass = classifyArmFault({
        failureKind: 'coding-exited-without-result',
        exitEvidence: hold ? { reason: 'harness-hung', harnessHold: hold } : null,
      });
      const emptyFeatureDir = mkdtempSync(join(tmpdir(), 'wm-hang-eval-'));
      let budgetRows: unknown;
      try {
        budgetRows = buildBudgetExhaustions({ stageResultsDir: emptyFeatureDir });
      } finally {
        rmSync(emptyFeatureDir, { recursive: true, force: true });
      }
      const reason = !assertion.ok
        ? assertion.reason ?? 'assertion failed'
        : run.actions?.[0] !== 'bounded-relaunch'
          ? `expected the first action to be bounded-relaunch, got ${run.actions?.join(',')}`
          : run.outcome !== 'merged'
            ? `expected merged, got ${run.outcome}`
            : faultClass !== 'harness-fault'
              ? `expected harness-fault attribution, got ${faultClass}`
              : budgetRows !== undefined
                ? 'a hung harness produced a budget-exhaustion (model-fault) row'
                : null;
      if (reason) {
        failures.push({ fixture: 'native-harness-hang.json', reason });
        console.error(`  FAIL  native-harness-hang.json — ${reason}`);
      } else {
        passed += 1;
        console.log(`  PASS  native-harness-hang.json — retried=${run.actions?.join(',')} faultClass=${faultClass} modelRows=none`);
      }
    } catch (err: unknown) {
      failures.push({ fixture: 'native-harness-hang.json', reason: err instanceof Error ? err.message : String(err) });
      console.error(`  FAIL  native-harness-hang.json — ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // HOK-3717: drive dir-based launchable-issue-incident fixtures.
  const hok3717FixturePath = join(REAL_FIXTURES_DIR, 'hok3717-epics-in-picker', 'incident.json');
  if (existsSync(hok3717FixturePath)) {
    runs += 1;
    try {
      const hok3717 = JSON.parse(readFileSync(hok3717FixturePath, 'utf8')) as {
        schemaVersion: string;
        oracle: { filteredIds: string[]; candidateIds: string[]; containerWarningTasks: string[] };
        backlog: unknown[];
      };
      if (hok3717.schemaVersion !== 'launchable-issue-incident/1') {
        throw new Error(`unexpected schemaVersion: ${hok3717.schemaVersion}`);
      }
      const byIdentifier = new Map<string, Record<string, unknown>>(
        hok3717.backlog.map((item) => {
          const i = item as Record<string, unknown>;
          return [i['identifier'] as string, i];
        }),
      );
      let hok3717Failures = 0;
      for (const id of hok3717.oracle.filteredIds) {
        const item = byIdentifier.get(id);
        if (!item) throw new Error(`filteredId ${id} not found in backlog`);
        const candidate: LaunchableIssueCandidate = {
          title: item['title'] as string,
          labels: ((item['labels'] as Record<string, unknown>)?.['nodes'] as Array<{ name: string }>) ?? [],
          children: item['children'] as LaunchableIssueCandidate['children'],
        };
        if (isLaunchableIssue(candidate) !== false) {
          failures.push({ fixture: 'hok3717-epics-in-picker', reason: `filteredId ${id} should not be launchable` });
          console.error(`  FAIL  hok3717-epics-in-picker — filteredId ${id} should not be launchable`);
          hok3717Failures += 1;
        }
      }
      for (const id of hok3717.oracle.candidateIds) {
        const item = byIdentifier.get(id);
        if (!item) throw new Error(`candidateId ${id} not found in backlog`);
        const candidate: LaunchableIssueCandidate = {
          title: item['title'] as string,
          labels: ((item['labels'] as Record<string, unknown>)?.['nodes'] as Array<{ name: string }>) ?? [],
          children: item['children'] as LaunchableIssueCandidate['children'],
        };
        if (isLaunchableIssue(candidate) !== true) {
          failures.push({ fixture: 'hok3717-epics-in-picker', reason: `candidateId ${id} should be launchable` });
          console.error(`  FAIL  hok3717-epics-in-picker — candidateId ${id} should be launchable`);
          hok3717Failures += 1;
        }
      }
      for (const id of hok3717.oracle.containerWarningTasks) {
        const item = byIdentifier.get(id);
        if (!item) throw new Error(`containerWarningTask ${id} not found in backlog`);
        const { containerWarnings } = emitBacklogRecord(item as unknown as LinearIssue);
        if (containerWarnings.length === 0) {
          failures.push({ fixture: 'hok3717-epics-in-picker', reason: `containerWarningTask ${id} expected at least one container warning` });
          console.error(`  FAIL  hok3717-epics-in-picker — containerWarningTask ${id} expected at least one container warning`);
          hok3717Failures += 1;
        }
      }
      if (hok3717Failures === 0) {
        passed += 1;
        console.log(`  PASS  hok3717-epics-in-picker — filtered=${hok3717.oracle.filteredIds.join(',')} candidates=${hok3717.oracle.candidateIds.join(',')}`);
      }
    } catch (err: unknown) {
      failures.push({ fixture: 'hok3717-epics-in-picker', reason: err instanceof Error ? err.message : String(err) });
      console.error(`  FAIL  hok3717-epics-in-picker — ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // HOK-3749: the mill-behind-base incident replays through the real I11.
  const hok3749FixturePath = join(REAL_FIXTURES_DIR, 'hok3749-mill-behind-base', 'incident.json');
  if (!existsSync(hok3749FixturePath)) throw new Error(`required HOK-3749 replay fixture missing: ${hok3749FixturePath}`);
  runs += 1;
  try {
    const reason = millCodeReplayFailure(replayMillCodeIncident(hok3749FixturePath));
    if (reason) {
      failures.push({ fixture: 'hok3749-mill-behind-base', reason });
      console.error(`  FAIL  hok3749-mill-behind-base — ${reason}`);
    } else {
      passed += 1;
      console.log('  PASS  hok3749-mill-behind-base — one I11 finding, cleared after restart');
    }
  } catch (err: unknown) {
    failures.push({ fixture: 'hok3749-mill-behind-base', reason: err instanceof Error ? err.message : String(err) });
    console.error(`  FAIL  hok3749-mill-behind-base — ${err instanceof Error ? err.message : String(err)}`);
  }

  console.log('');
  console.log(`[incident-replay-harness] ${passed}/${runs} fixture runs passed`);
  if (failures.length > 0) {
    console.error(`[incident-replay-harness] ${failures.length} failure(s):`);
    for (const f of failures) console.error(`  - ${f.fixture}: ${f.reason}`);
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(`[incident-replay-harness] unexpected error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
