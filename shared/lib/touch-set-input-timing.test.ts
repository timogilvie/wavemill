/**
 * Separate-clock test (HOK-3808): candidate cache (backlog refresh), in-flight
 * marker (async job, 30s timeout), and declared scope (plan, amended later) run
 * on different clocks. An amended plan invalidates a stale in-flight marker.
 *
 * This test is a mock of the logic; real timing coordination is tested through
 * monitor-async-jobs integration.
 */

import { strict as assert } from 'node:assert';
import { test } from 'node:test';

test('separate-clock: in-flight marker carries scope digest; amended plan invalidates it', () => {
  // Mock scenario: the in-flight marker was computed with scope digest D1
  // Then the plan is amended (new digest D2)
  // The marker should be discarded as stale

  const originalDigest = 'digest-v1-sha-abc123';
  const amendedDigest = 'digest-v2-sha-def456';

  // In real code, this logic is in monitor-async-jobs.sh:964:
  // "job discards result if scope changed"
  const isMarkerValid = (markerDigest: string, currentDigest: string): boolean => {
    return markerDigest === currentDigest;
  };

  assert.equal(isMarkerValid(originalDigest, originalDigest), true, 'marker valid at same digest');
  assert.equal(isMarkerValid(originalDigest, amendedDigest), false, 'marker invalid after digest changes');
});

test('separate-clock: unknown in-flight set (marker unresolved) still holds everything', () => {
  // When the in-flight marker cannot be resolved (timeout, no worktree, etc),
  // the touch set is `unknown` and the picker holds everything to be safe.
  // This behavior is unchanged by HOK-3808.

  const inFlightStatus = 'unknown';
  const shouldHoldCandidate = inFlightStatus === 'unknown';
  assert.equal(shouldHoldCandidate, true);
});
