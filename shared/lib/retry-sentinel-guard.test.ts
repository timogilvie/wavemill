import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkGuardSource, formatGuardResult, runSourceGuard } from '../../tools/lib/source-guard.ts';
import { RETRY_SENTINEL_GUARD } from './retry-sentinel-guard.ts';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
// Build `${…}` fragments by concatenation so the template-curly guard does not
// flag these fixtures (plain strings must never contain `${…}`).
const dollarOpen = '$' + '{';

const patternsOf = (file: string, source: string) =>
  checkGuardSource(RETRY_SENTINEL_GUARD, file, source).map((finding) => finding.pattern);

describe('retry-sentinel guard — forbidden shapes', () => {
  it('flags hand-built bounded-retry storage paths in shell', () => {
    assert.deepEqual(patternsOf('a.sh', 'echo 1 > "$state_dir/.retry-' + dollarOpen + 'bucket}-count"\n'), ['retry-state-file']);
    assert.deepEqual(patternsOf('a.sh', 'cat "$dir/.retry-$bucket-head"\n'), ['retry-state-file']);
    assert.deepEqual(patternsOf('a.sh', 'touch "$dir/.retry-coding-dirty-handoff-exhausted"\n'), ['retry-state-file']);
    assert.deepEqual(patternsOf('a.sh', 'rm -f "$dir/.failed-ready-recheck-last-at"\n'), ['retry-state-file']);
  });

  it('flags hand-built storage paths and bare prefixes in TS', () => {
    assert.deepEqual(patternsOf('a.ts', 'const p = join(dir, `.retry-' + dollarOpen + 'bucket}-exhausted`);\n'), ['retry-state-file']);
    assert.deepEqual(patternsOf('a.ts', 'const prefix = `.retry-' + dollarOpen + 'bucket}-`;\n'), ['retry-state-file']);
  });

  it('flags a new private attempt-counter state file', () => {
    assert.deepEqual(patternsOf('a.ts', "const f = join(dir, '.relaunch-attempts.json');\n"), ['private-attempt-counter-file']);
    assert.deepEqual(patternsOf('a.sh', 'echo "$n" > "$feature_dir/.review-retries"\n'), ['private-attempt-counter-file']);
    assert.deepEqual(patternsOf('a.sh', 'echo "$n" > "$feature_dir/.push-retry-count"\n'), ['private-attempt-counter-file']);
  });

  it('flags legacy retry files and generic count files', () => {
    assert.deepEqual(patternsOf('a.sh', 'retry_file="/tmp/wavemill-$session-$issue.retry"\n'), ['legacy-private-retry-file']);
    assert.deepEqual(patternsOf('a.sh', 'count_file="/tmp/wavemill-456-count"\n'), ['private-count-file']);
    assert.deepEqual(patternsOf('a.sh', 'count_file="$state_dir/.transient-mergeability-count"\n'), ['private-count-file']);
    assert.deepEqual(patternsOf('a.sh', 'count_file="' + dollarOpen + 'state_dir}/.transient-mergeability-count"\n'), ['private-count-file']);
  });
});

describe('retry-sentinel guard — clean shapes', () => {
  it('ignores the helper API, unrelated dotfiles, and prose', () => {
    const source = [
      'bounded_retry_increment "$state_dir" "stage-exit-leftover"',
      'if bounded_retry_is_exhausted "$state_dir" "$bucket"; then',
      'cat "$state_dir/.retry-policy.json"',
      'max_attempts=3',
      '# a private .retry-foo-count file would be wrong here',
      '',
    ].join('\n');
    assert.deepEqual(patternsOf('a.sh', source), []);
    assert.deepEqual(patternsOf('a.ts', 'const retry = createStateDirRetry({ stateDir, bucket });\nconst attempts = 3;\n'), []);
  });

  it('honours the allow-retry-sentinel suppression', () => {
    assert.deepEqual(patternsOf('a.sh', '# allow-retry-sentinel: detection only\ncat "$d/.retry-x-count"\n'), []);
  });
});

describe('stage retry input ownership', () => {
  it('rejects output-keyed admission and accounting', () => {
    for (const name of ['_monitor_claim_failed_stage_action', '_dispatch_failed_stage_recovery']) {
      const source = `${name}() {\n  bounded_retry_gate "$feature_dir" "$bucket" "$head" 3\n}\n`;
      assert.deepEqual(patternsOf('shared/lib/wavemill-monitor.sh', source), ['stage-retry-input']);
    }
  });

  it('requires the adapter to delegate stage result reads', () => {
    const start = 'stage_failure_retry_key() {\n';
    const reader = '  stage_remediation_input_identity "$issue" "$feature_dir" "$stage" "$run_id"\n';
    assert.deepEqual(patternsOf('shared/lib/wavemill-monitor.sh', start + reader + '}\n'), []);
    const privateRead = '  checks="$(jq .artifacts.remediationFailures "$result")"\n';
    assert.deepEqual(patternsOf('shared/lib/wavemill-monitor.sh', start + reader + privateRead + '}\n'), ['stage-retry-input']);
  });

  it('accepts both callers consuming the declared input key', () => {
    const source = '_monitor_claim_failed_stage_action() {\n'
      + '  retry_identity="$(stage_failure_retry_key "$issue" "$feature_dir" "$stage")"\n'
      + '  bounded_retry_gate "$feature_dir" "$bucket" "$retry_key" 3\n}\n';
    assert.deepEqual(patternsOf('shared/lib/wavemill-monitor.sh', source), []);
  });
});

describe('exhausted tracked-job ownership', () => {
  it('rejects a stage failure writer in an exhausted branch', () => {
    const source = 'case "$decision" in\n  exhausted|exhausted-quiet)\n    write_stage_result x\n    ;;\nesac\n';
    assert.deepEqual(patternsOf('shared/lib/monitor-async-jobs.sh', source), ['exhausted-job-no-stage-failure']);
  });

  it('accepts exhaustion that only holds the consumer', () => {
    const source = 'case "$decision" in\n  exhausted|exhausted-quiet)\n    return 4\n    ;;\nesac\n';
    assert.deepEqual(patternsOf('shared/lib/monitor-async-jobs.sh', source), []);
  });
});

describe('no-cleanup-private-counter structural check', () => {
  it('fires on cleanupEpisode.attemptCount in a TypeScript file', () => {
    const source = [
      'function getAttempts(ep: CleanupEpisode) {',
      '  return ep.cleanupEpisode.attemptCount ?? 0;',
      '}',
    ].join('\n');
    const findings = checkGuardSource(RETRY_SENTINEL_GUARD, 'shared/lib/cleanup-controller.ts', source);
    const f = findings.filter((x) => x.pattern === 'no-cleanup-private-counter');
    assert.equal(f.length, 1);
    assert.equal(f[0]!.line, 2);
  });

  it('fires on cleanup_episode_max_attempts in a shell file', () => {
    const source = [
      'local max',
      'max="$(cleanup_episode_max_attempts)"',
      '[[ $count -ge $max ]] && return 1',
    ].join('\n');
    const findings = checkGuardSource(RETRY_SENTINEL_GUARD, 'shared/lib/wavemill-monitor.sh', source);
    const f = findings.filter((x) => x.pattern === 'no-cleanup-private-counter');
    assert.equal(f.length, 1);
    assert.equal(f[0]!.line, 2);
  });

  it('fires on cleanupEpisode.attemptCount in any TypeScript file', () => {
    const source = 'const n = state.cleanupEpisode.attemptCount;\n';
    const findings = checkGuardSource(RETRY_SENTINEL_GUARD, 'shared/lib/cleanup-reporter.ts', source);
    const f = findings.filter((x) => x.pattern === 'no-cleanup-private-counter');
    assert.equal(f.length, 1);
  });

  it('accepts clean source with no private counter references', () => {
    const source = [
      'function runCleanup() {',
      '  bounded_retry_increment "$dir" "$bucket" "$head" "" "physical-step-failure";',
      '}',
    ].join('\n');
    const findings = checkGuardSource(RETRY_SENTINEL_GUARD, 'shared/lib/wavemill-common.sh', source);
    const f = findings.filter((x) => x.pattern === 'no-cleanup-private-counter');
    assert.equal(f.length, 0);
  });

  it('suppresses when allow-retry-sentinel comment is present', () => {
    const source = [
      '// allow-retry-sentinel: observer use — reads attempt count for display only',
      'const count = ep.cleanupEpisode.attemptCount;',
    ].join('\n');
    const findings = checkGuardSource(RETRY_SENTINEL_GUARD, 'shared/lib/status-renderer.ts', source);
    const f = findings.filter((x) => x.pattern === 'no-cleanup-private-counter');
    assert.equal(f.length, 0);
  });

  it('guard source and test files are excluded — the description string cannot cause a self-match', () => {
    // The check description contains both banned patterns as documentation text.
    // invariantPaths excludes 'shared/lib/retry-sentinel-guard.ts' and includeTests:false
    // excludes *.test.ts files, so runSourceGuard never scans either.
    const result = runSourceGuard(RETRY_SENTINEL_GUARD, repoRoot);
    assert.equal(
      result.findings.filter((f) => f.pattern === 'no-cleanup-private-counter').length,
      0,
    );
  });
});

describe('retry-sentinel guard — repository', () => {
  it('passes at HEAD with the seeded allowlist', () => {
    const result = runSourceGuard(RETRY_SENTINEL_GUARD, repoRoot);
    assert.deepEqual(result.findings, [], formatGuardResult(RETRY_SENTINEL_GUARD, result));
    assert.ok(result.scannedFiles > 0);
  });
});
