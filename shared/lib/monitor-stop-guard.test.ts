import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import { checkGuardSource, formatGuardResult, runSourceGuard } from '../../tools/lib/source-guard.ts';
import { MONITOR_STOP_GUARD, findTrapViolations } from './monitor-stop-guard.ts';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const GUARDED_FILE = 'shared/lib/wavemill-monitor.sh';

const patternsOf = (source: string) => checkGuardSource(MONITOR_STOP_GUARD, GUARDED_FILE, source).map((f) => f.pattern);

describe('monitor-stop guard (HOK-3774)', () => {
  it('flags the incident shape: a combined EXIT/INT/TERM trap whose handler returns', () => {
    const src = [
      'cleanup_dashboard_pane() {',
      '  tmux kill-pane -t "$pane" || true',
      '}',
      'trap cleanup_dashboard_pane EXIT INT TERM',
    ].join('\n');
    const matches = findTrapViolations(src);
    assert.equal(matches.length, 1);
    assert.match(matches[0].detail ?? '', /INT\/TERM/);
    assert.deepEqual(patternsOf(src), ['monitor-trap-exits']);
  });

  it('does not flag separated traps where INT/TERM exit directly', () => {
    const src = [
      'cleanup_dashboard_pane() {',
      '  tmux kill-pane -t "$pane" || true',
      '}',
      'trap cleanup_dashboard_pane EXIT',
      "trap 'exit 130' INT",
      "trap 'exit 143' TERM",
    ].join('\n');
    assert.deepEqual(findTrapViolations(src), []);
    assert.deepEqual(patternsOf(src), []);
  });

  it('does not flag a function handler whose body exits', () => {
    const src = ['stop_monitor_child() {', '  exit 143', '}', 'trap stop_monitor_child TERM'].join('\n');
    assert.deepEqual(findTrapViolations(src), []);
  });

  it('flags a function handler for TERM whose body never exits', () => {
    const src = ['handle_shutdown() {', '  cleanup_panes', '}', 'trap handle_shutdown INT TERM'].join('\n');
    const matches = findTrapViolations(src);
    assert.equal(matches.length, 1);
    assert.match(matches[0].detail ?? '', /handle_shutdown/);
  });

  it('flags a quoted handler with an internal space that does not exit', () => {
    const src = ["trap 'echo oops' INT"].join('\n');
    const matches = findTrapViolations(src);
    assert.equal(matches.length, 1);
    assert.match(matches[0].detail ?? '', /does not exit/);
  });

  it('does not flag a quoted handler with an internal space that does exit', () => {
    const src = ["trap 'exit 130' INT", 'trap \'exit 143\' TERM'].join('\n');
    assert.deepEqual(findTrapViolations(src), []);
  });

  it('allows resetting INT/TERM to the default disposition', () => {
    const src = ['trap - INT TERM'].join('\n');
    assert.deepEqual(findTrapViolations(src), []);
  });

  it('ignores an EXIT-only trap on a non-exiting handler', () => {
    const src = ['cleanup() {', '  rm -f "$tmp"', '}', 'trap cleanup EXIT'].join('\n');
    assert.deepEqual(findTrapViolations(src), []);
  });

  it('honours the allow-monitor-stop-contract suppression', () => {
    const src = [
      'cleanup_dashboard_pane() {',
      '  tmux kill-pane -t "$pane" || true',
      '}',
      '# allow-monitor-stop-contract: documented exception',
      'trap cleanup_dashboard_pane EXIT INT TERM',
    ].join('\n');
    assert.deepEqual(patternsOf(src), []);
  });

  it('passes at HEAD: the monitor and supervisor traps on INT/TERM exit', () => {
    const result = runSourceGuard(MONITOR_STOP_GUARD, repoRoot);
    assert.deepEqual(result.findings, [], formatGuardResult(MONITOR_STOP_GUARD, result));
  });
});
