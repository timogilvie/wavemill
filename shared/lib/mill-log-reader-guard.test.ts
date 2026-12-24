import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkGuardSource, runSourceGuard } from '../../tools/lib/source-guard.ts';
import { MILL_LOG_READER_GUARD } from './mill-log-reader-guard.ts';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const journey = 'tests/journeys/example.journey.sh';

const patternsOf = (file: string, source: string) =>
  checkGuardSource(MILL_LOG_READER_GUARD, file, source).map((finding) => finding.pattern);

describe('mill-log-reader guard (HOK-3715)', () => {
  it('flags a direct read of the mill log in a journey file', () => {
    // protects: the HOK-3715 incident shape — a private `cat status.log | grep -q`
    // read that SIGPIPEs under pipefail instead of using the shared reader.
    assert.deepEqual(
      patternsOf(journey, 'cat "$JOURNEY_TMP/logs/status.log" | grep -q needle\n'),
      ['direct-log-path-access'],
    );
  });

  it('flags a private copy of a reader function', () => {
    assert.deepEqual(
      patternsOf(journey, 'monitor_logged() { sed s/x/y/ f | grep -qF "$1"; }\n'),
      ['private-reader-definition'],
    );
  });

  it('ignores commented lines', () => {
    assert.deepEqual(patternsOf(journey, '# cat "$JOURNEY_TMP/logs/status.log"\n'), []);
  });

  it('accepts a line carrying a non-empty allow reason', () => {
    assert.deepEqual(
      patternsOf(journey, 'cat "$JOURNEY_TMP/logs/status.log" # allow-mill-log-reader: dashboard frame check\n'),
      [],
    );
  });

  it('does not flag the shared reader calls', () => {
    assert.deepEqual(patternsOf(journey, 'journey_mill_logged "settled without a result"\n'), []);
  });

  it('passes on the final tree', () => {
    const result = runSourceGuard(MILL_LOG_READER_GUARD, repoRoot);
    assert.deepEqual(result.findings, []);
  });
});
