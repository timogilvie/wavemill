/**
 * HOK-3717 incident replay (2026-12-17): epics appeared in picker; tasks
 * blocked by epics were held forever. This test replays the incident backlog
 * through emitBacklogRecords and asserts the fix holds.
 */
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { emitBacklogRecords } from './plan-queue-utils.ts';
import type { LinearIssue } from './linear.ts';

const fixtureDir = join(
  dirname(fileURLToPath(import.meta.url)),
  '../../tests/fixtures/incident-replay/real/hok3717-epics-in-picker',
);

function loadFixture() {
  const raw = readFileSync(join(fixtureDir, 'incident.json'), 'utf8');
  const fixture = JSON.parse(raw) as {
    oracle: { filteredIds: string[]; candidateIds: string[]; containerWarningTasks: string[] };
    backlog: LinearIssue[];
  };
  return fixture;
}

describe('HOK-3717 incident replay — epics in picker', () => {
  it('no epic from the incident backlog is emitted as a candidate', () => {
    const { backlog, oracle } = loadFixture();
    const { records } = emitBacklogRecords(backlog);
    const candidateIds = records.map((r) => r.id);
    for (const id of oracle.filteredIds) {
      assert.ok(
        !candidateIds.includes(id),
        `${id} must be filtered out but was emitted as a candidate`,
      );
    }
  });

  it('tasks blocked only by epics are emitted as candidates', () => {
    const { backlog, oracle } = loadFixture();
    const { records } = emitBacklogRecords(backlog);
    const candidateIds = records.map((r) => r.id);
    for (const id of oracle.candidateIds) {
      assert.ok(
        candidateIds.includes(id),
        `${id} must be a candidate but was filtered out`,
      );
    }
  });

  it('tasks blocked by epics have no dependsOn entries (epic relation is dropped)', () => {
    const { backlog, oracle } = loadFixture();
    const { records } = emitBacklogRecords(backlog);
    for (const id of oracle.candidateIds) {
      const record = records.find((r) => r.id === id);
      assert.ok(record, `${id} should be in records`);
      assert.deepEqual(
        record.dependsOn,
        [],
        `${id} must not carry an epic as a dependsOn entry`,
      );
    }
  });

  it('tasks blocked by epics each have exactly one container warning', () => {
    const { backlog, oracle } = loadFixture();
    const { containerWarnings } = emitBacklogRecords(backlog);
    for (const id of oracle.containerWarningTasks) {
      const warnings = containerWarnings.filter((w) => w.taskId === id);
      assert.equal(
        warnings.length,
        1,
        `${id} should have exactly one container warning (got ${warnings.length})`,
      );
      assert.match(
        warnings[0]!.message,
        /container/i,
        `container warning for ${id} should mention 'container'`,
      );
    }
  });

  it('total candidates equals oracle candidateIds count', () => {
    const { backlog, oracle } = loadFixture();
    const { records } = emitBacklogRecords(backlog);
    assert.equal(records.length, oracle.candidateIds.length);
  });
});
