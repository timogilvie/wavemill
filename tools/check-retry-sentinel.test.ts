import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { checkGuardSource } from './lib/source-guard.ts';
import { RETRY_SENTINEL_GUARD } from '../shared/lib/retry-sentinel-guard.ts';

describe('check-retry-sentinel: no-cleanup-private-counter structural check', () => {
  // protects: HOK-3680 — the deleted private counter must not be re-introduced anywhere.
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

  it('fires on cleanupEpisode.attemptCount in a non-common-sh TypeScript file (scope was previously too narrow)', () => {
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
});
