import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  TOOL_FAILURE_LOG_MAX_BYTES,
  TOOL_FAILURE_LOG_MAX_LINES,
  toolFailureDetailLine,
  toolFailureTail,
  writeToolFailureLog,
} from './tool-failure-detail.ts';

// HOK-3716 / PR #1995: PR body prose preceded the stamp tool's error.
const STAMP_OUTPUT = [
  '- `shared/lib/task-settlement.ts` — new `issueSettledOutcome(...)` helper',
  '- tests for the settlement seam',
  'Error: Expected resolved_model for planner inherited',
  '    at stamp (tools/stamp-pr-route.ts:120:11)',
].join('\n');

describe('toolFailureDetailLine (HOK-3769)', () => {
  it('takes the error line, not the first line of output', () => {
    assert.equal(toolFailureDetailLine(STAMP_OUTPUT), 'Error: Expected resolved_model for planner inherited');
  });

  it('names the CLI cause in a multi-line preflight message', () => {
    const message = 'Claude CLI is not available or not working properly.\n\nError: Claude CLI authentication failed (claude CLI returned is_error: Not logged in · Please run /login).';
    assert.match(toolFailureDetailLine(message), /Not logged in/);
  });

  it('falls back to the last non-empty line when nothing reads as an error', () => {
    assert.equal(toolFailureDetailLine('first\nsecond\n\n'), 'second');
    assert.equal(toolFailureDetailLine(''), '');
  });

  it('redacts credentials in the detail', () => {
    const detail = toolFailureDetailLine('failed with CLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat01-abcdefghijklmnopqrstuvwxyz');
    assert.doesNotMatch(detail, /sk-ant-oat01/);
    assert.match(detail, /CLAUDE_CODE_OAUTH_TOKEN=\[REDACTED\]/);
  });
});

describe('writeToolFailureLog (HOK-3769)', () => {
  it('keeps the bounded tail under the feature dir', () => {
    const featureDir = mkdtempSync(join(tmpdir(), 'tool-failure-detail-'));
    try {
      const noise = Array.from({ length: 200 }, (_, i) => `line ${i} ${'x'.repeat(60)}`).join('\n');
      const path = writeToolFailureLog(featureDir, 'stamp-pr-route', `${noise}\n${STAMP_OUTPUT}`);
      assert.equal(path, join(featureDir, '.tool-failure-stamp-pr-route.log'));
      const text = readFileSync(path!, 'utf8');
      assert.ok(Buffer.byteLength(text) <= TOOL_FAILURE_LOG_MAX_BYTES + 1);
      assert.ok(text.trimEnd().split('\n').length <= TOOL_FAILURE_LOG_MAX_LINES);
      assert.match(text, /Expected resolved_model/);
      assert.doesNotMatch(text, /line 0 /);
    } finally {
      rmSync(featureDir, { recursive: true, force: true });
    }
  });

  it('returns null instead of throwing when the dir is missing', () => {
    assert.equal(writeToolFailureLog(join(tmpdir(), 'no-such-dir-3769', 'x'), 'review-changes', 'boom'), null);
  });

  it('bounds a single huge line by bytes', () => {
    assert.ok(Buffer.byteLength(toolFailureTail('y'.repeat(10_000))) <= TOOL_FAILURE_LOG_MAX_BYTES);
  });
});
