import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseGhJsonOutput } from './gh-json-output.ts';

// Verbatim shape of the advisory block gh 2.105 writes to stderr after
// `gh pr view` on an open PR (observed 2026-12-08).
const GH_EVENT_LISTEN_HINT = [
  'hint: if you need to wait for this pull request to be reviewed, merged, or closed before continuing, use this instead of polling:',
  '    gh event listen --resource https://github.com/o/r/pull/42 --event com.github.pull_request.review.submitted.v1,com.github.pull_request.state.changed.v1',
  '  - It prints the first event as a JSON line on stdout and exits; run it again to wait for the next one.',
  '  - Events carry no details; read the pull request to see what changed.',
  '  - Event subscriptions are in preview and may not be enabled for your account.',
].join('\n');

describe('parseGhJsonOutput', () => {
  it('parses plain gh JSON output', () => {
    assert.deepEqual(parseGhJsonOutput('{"headRefOid":"abc"}\n'), { headRefOid: 'abc' });
  });

  it('parses the payload when gh appends the event-listen hint', () => {
    assert.deepEqual(parseGhJsonOutput(`{"headRefOid":"abc"}\n${GH_EVENT_LISTEN_HINT}\n`), { headRefOid: 'abc' });
  });

  it('parses the payload when the hint arrives first', () => {
    assert.deepEqual(parseGhJsonOutput(`${GH_EVENT_LISTEN_HINT}\n[{"name":"ci"}]\n`), [{ name: 'ci' }]);
  });

  it('throws when gh printed no JSON at all', () => {
    assert.throws(() => parseGhJsonOutput('no pull requests found for branch "x"'), SyntaxError);
  });
});
