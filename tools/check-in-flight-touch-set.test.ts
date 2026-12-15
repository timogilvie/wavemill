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
});
