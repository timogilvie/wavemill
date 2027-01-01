import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkGuardSource, runSourceGuard } from './lib/source-guard.ts';
import { IN_FLIGHT_TOUCH_SET_GUARD } from '../shared/lib/in-flight-touch-set-guard.ts';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const TOOL = 'tools/compute-in-flight-touch-set.ts';
const JOBS = 'shared/lib/monitor-async-jobs.sh';
const MONITOR = 'shared/lib/wavemill-monitor.sh';
const patternsOf = (file: string, source: string) =>
  checkGuardSource(IN_FLIGHT_TOUCH_SET_GUARD, file, source).map((finding) => finding.pattern);

describe('in-flight touch-set guard (HOK-3660)', () => {
  it('rejects a phase branch or a private prediction in the tool', () => {
    assert.deepEqual(patternsOf(TOOL, "if (phase === 'planning') {\n"), ['touch-set-phase-switch']);
    assert.deepEqual(patternsOf(TOOL, 'const touch = predictTouchSetDeterministic(task, probe);\n'), ['touch-set-private-prediction']);
  });

  it('rejects the branch diff standing in for the whole set, anywhere', () => {
    assert.deepEqual(patternsOf('shared/lib/other.ts', 'const { files } = computeBranchOwnTouchSet(options);\n'), ['touch-set-diff-only']);
  });

  it('rejects phase plumbing in the gate, the job and the call site', () => {
    assert.deepEqual(patternsOf(JOBS, 'in_flight_touch_set_gate() {\n  local phase="$6"\n}\nother() {\n  local phase="$1"\n}\n'), ['touch-set-phase-plumbing']);
    assert.deepEqual(patternsOf(JOBS, 'tool "$TOOLS_DIR/compute-in-flight-touch-set.ts" \\\n  --phase "$p"\n'), ['touch-set-phase-plumbing']);
    assert.deepEqual(patternsOf(MONITOR, '_f="$(in_flight_touch_set_gate "$_ai" "$_ai_phase")"\n_ai_phase=x\n'), ['touch-set-phase-plumbing']);
  });

  it('honours the suppression marker', () => {
    assert.deepEqual(patternsOf(TOOL, '// allow-in-flight-touch-set: fixture\nconst phase = 1;\n'), []);
  });

  it('finds nothing in the repository', () => {
    const result = runSourceGuard(IN_FLIGHT_TOUCH_SET_GUARD, repoRoot);
    assert.deepEqual(result.findings, []);
    assert.equal(result.scannedFiles > 0, true);
  });

  // HOK-3808: the three rules added to make both sides of a hold pass the
  // same path filter, and make the held line name only the overlap.
  const PREDICTOR = 'shared/lib/touch-set-predictor.ts';
  const IN_FLIGHT = 'shared/lib/in-flight-touch-sets.ts';
  const PLAN_QUEUE = 'shared/lib/plan-queue-utils.ts';

  it('rejects a hardcoded .wavemill/ path literal or a private ignore array, only in the two touch-set modules', () => {
    assert.deepEqual(patternsOf(PREDICTOR, "const p = '.wavemill/foo.json';\n"), ['wavemill-path-literal']);
    assert.deepEqual(patternsOf(PREDICTOR, 'const DEFAULT_IGNORE_PATTERNS = [\n'), ['wavemill-path-literal']);
    // Same text elsewhere is not this guard's concern (scoped to the two modules).
    assert.deepEqual(patternsOf('shared/lib/other.ts', "const p = '.wavemill/foo.json';\n"), []);
  });

  it('rejects a held detail that reads the in-flight task\'s whole file list, only in plan-queue-utils.ts', () => {
    assert.deepEqual(patternsOf(PLAN_QUEUE, 'const files = [...match.files, ...(inflight.files ?? [])];\n'), ['held-detail-union']);
    assert.deepEqual(patternsOf(PLAN_QUEUE, 'const files = mergeFiles(match.files, inflight.files);\n'), ['held-detail-union']);
    // The real overlap-only line must not itself be a false positive.
    assert.deepEqual(patternsOf(PLAN_QUEUE, 'const files = [...match.files];\n'), []);
    // Same text elsewhere is not this guard's concern (scoped to plan-queue-utils.ts).
    assert.deepEqual(patternsOf('shared/lib/other.ts', 'const files = [...match.files, ...(inflight.files ?? [])];\n'), []);
  });

  it('rejects a touch-set builder whose body never reaches the task-work filter', () => {
    const bypassed = [
      'function predictTouchSetDeterministic(task, probe) {',
      '  const entries = new Map();',
      '  return { entries };',
      '}',
    ].join('\n');
    assert.deepEqual(patternsOf(PREDICTOR, bypassed), ['filter-not-applied']);

    const filtered = [
      'function predictTouchSetDeterministic(task, probe) {',
      '  const entries = new Map();',
      '  if (probe.taskWorkFacts) {',
      '    const facts = probe.taskWorkFacts([...entries.keys()]);',
      '    for (const [path, entry] of entries) { if (!isTaskWorkPath(path, facts.get(path))) entries.delete(path); }',
      '  }',
      '  return { entries };',
      '}',
    ].join('\n');
    assert.deepEqual(patternsOf(PREDICTOR, filtered), []);
  });

  it('ignores a commented-out builder definition or a comment-only mention of the filter', () => {
    // A definition line that is itself a whole-line comment is not a real
    // builder to check.
    assert.deepEqual(patternsOf(PREDICTOR, '// function predictTouchSetDeterministic(task, probe) {\n// return {};\n// }\n'), []);
    // A real, unfiltered builder body whose only mention of the filter is in
    // a comment still counts as missing the filter.
    const commentOnlyMention = [
      'function expandDeclaredPaths(worktree, entries) {',
      '  // TODO: call filterTaskWorkPaths here eventually',
      '  return entries;',
      '}',
    ].join('\n');
    assert.deepEqual(patternsOf(IN_FLIGHT, commentOnlyMention), ['filter-not-applied']);
  });

  it('honours the suppression marker on the three new rules', () => {
    assert.deepEqual(patternsOf(PREDICTOR, "// allow-in-flight-touch-set: fixture\nconst p = '.wavemill/foo.json';\n"), []);
    assert.deepEqual(patternsOf(PLAN_QUEUE, '// allow-in-flight-touch-set: fixture\nconst files = mergeFiles(match.files, inflight.files);\n'), []);
  });
});
