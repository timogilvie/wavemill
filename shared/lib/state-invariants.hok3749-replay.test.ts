/**
 * HOK-3749 incident replay (2026-12-18): the mill ran at 61734f91 while
 * origin/auto/integration was at df744964, 14 commits ahead on mill code.
 * Before the fix nothing recorded the mill's code SHA and nothing raised the
 * gap. The replay drives the real commit range through I11.
 */
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { millCodeReplayFailure, replayMillCodeIncident } from '../../tests/lib/mill-code-replay.ts';

const fixturePath = join(
  dirname(fileURLToPath(import.meta.url)),
  '../../tests/fixtures/incident-replay/real/hok3749-mill-behind-base/incident.json',
);

describe('HOK-3749 incident replay — mill behind its base', () => {
  it('raises exactly one I11 finding with a stable signature, and none after the restart', () => {
    const result = replayMillCodeIncident(fixturePath);
    assert.equal(millCodeReplayFailure(result), null);
  });

  it('counts only commits that touch wavemill-owned paths', () => {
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
