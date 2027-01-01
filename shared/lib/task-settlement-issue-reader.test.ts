/**
 * HOK-3716: the one issue-level settled reader.
 *
 * `issueSettledOutcome` is the TS twin of `delivered_issue_ids`
 * (`attempt-identity.sh`), widened to every settled outcome and extended to
 * the archive. Tests cover every source and every priority rule.
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { issueSettledOutcome } from './task-settlement.ts';

describe('issueSettledOutcome', () => {
  let repoDir: string;
  beforeEach(() => { repoDir = mkdtempSync(join(tmpdir(), 'issue-settled-')); });
  afterEach(() => { rmSync(repoDir, { recursive: true, force: true }); });

  it('returns null for missing id or empty id', () => {
    assert.equal(issueSettledOutcome({}, '', repoDir), null);
    assert.equal(issueSettledOutcome({}, undefined as unknown as string, repoDir), null);
  });

  it('reads the live task row and returns its settled outcome', () => {
    // allow-task-literal: explicit synthetic row for the reader under test.
    const state = { tasks: { 'HOK-1': { lifecycle: { workflowOutcome: 'merged' } } } };
    assert.equal(issueSettledOutcome(state, 'HOK-1', repoDir), 'merged');
  });

  it('returns null when the live row is open (relaunched)', () => {
    // allow-task-literal: synthetic open row; the reader must treat it as live.
    const state = { tasks: { 'HOK-1': { status: 'active', phase: 'coding' } } };
    assert.equal(issueSettledOutcome(state, 'HOK-1', repoDir), null);
  });

  it('falls back to terminalTaskHistory', () => {
    const state = {
      tasks: {},
      // allow-task-literal: terminalTaskHistory is a settled-task archive, not workflow-state.
      terminalTaskHistory: { tasks: { 'HOK-2': { workflowOutcome: 'closed' } } },
    };
    assert.equal(issueSettledOutcome(state, 'HOK-2', repoDir), 'closed');
  });

  it('falls back to terminalTaskTombstones by .issue field', () => {
    const state = {
      tasks: {},
      terminalTaskTombstones: {
        'opaque-key-1': { issue: 'HOK-3', workflowOutcome: 'aborted' },
      },
    };
    assert.equal(issueSettledOutcome(state, 'HOK-3', repoDir), 'aborted');
  });

  it('picks the newest tombstone when several share an issue', () => {
    const state = {
      tasks: {},
      terminalTaskTombstones: {
        older: { issue: 'HOK-4', workflowOutcome: 'merged', recordedAt: '2026-10-01T00:00:00Z' },
        newer: { issue: 'HOK-4', workflowOutcome: 'closed', recordedAt: '2026-11-01T00:00:00Z' },
      },
    };
    assert.equal(issueSettledOutcome(state, 'HOK-4', repoDir), 'closed');
  });

  it('reads from the archive when nothing hot carries the issue', () => {
    mkdirSync(join(repoDir, '.wavemill', 'state-archive'), { recursive: true });
    writeFileSync(
      join(repoDir, '.wavemill', 'state-archive', 'tombstones.jsonl'),
      JSON.stringify({ issue: 'HOK-5', workflowOutcome: 'merged' }) + '\n',
    );
    assert.equal(issueSettledOutcome({ tasks: {} }, 'HOK-5', repoDir), 'merged');
  });

  it('maps `_c` challenger ids to their parent', () => {
    const state = {
      tasks: {},
      // allow-task-literal: terminalTaskHistory is a settled-task archive, not workflow-state.
      terminalTaskHistory: { tasks: { 'HOK-6': { workflowOutcome: 'merged' } } },
    };
    assert.equal(issueSettledOutcome(state, 'HOK-6_c', repoDir), 'merged');
  });

  it('returns null when the archive directory is missing', () => {
    assert.equal(issueSettledOutcome({ tasks: {} }, 'HOK-7', repoDir), null);
  });

  it('returns null for an unparsable state (no inference from unreadable source)', () => {
    assert.equal(issueSettledOutcome(null, 'HOK-8', repoDir), null);
  });
});
