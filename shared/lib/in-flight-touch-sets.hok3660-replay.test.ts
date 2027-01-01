import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadIncidentFixture } from './incident-fixture-converter.ts';
import { augmentPlanWithInFlight, computeInFlightTouchSet } from './in-flight-touch-sets.ts';
import { selectLaunchSet } from './plan-queue-utils.ts';

// Replays the 2026-12-12 incident: HOK-3642 entered coding with no commits, and
// the picker offered HOK-3604 although HOK-3642's plan declares its file.
const fixture = loadIncidentFixture(join(
  dirname(fileURLToPath(import.meta.url)),
  '../../tests/fixtures/incident-replay/real/hok3660-handoff-empty-touch-set.json',
));
const { declaredFiles, candidate, sharedFile } = fixture.incident.metadata as {
  declaredFiles: string[];
  candidate: { issue: string; predictedFiles: string[] };
  sharedFile: string;
};
const inFlightIssue = fixture.initialState.task.issue;

describe('HOK-3660 empty touch set at the coding handoff', () => {
  let repo: string;
  let featureDir: string;
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd: repo, encoding: 'utf-8' });

  before(() => {
    repo = mkdtempSync(join(tmpdir(), 'hok-3660-'));
    git('init', '-q', '-b', 'integration');
    // The incident's declared files are pre-existing tracked files in the real
    // repo (HOK-3808's existence gate would otherwise drop them as stray).
    for (const file of [...new Set([sharedFile, ...declaredFiles, '.gitignore'])]) {
      mkdirSync(dirname(join(repo, file)), { recursive: true });
      writeFileSync(join(repo, file), 'features/*/\n');
    }
    git('add', '-A');
    git('commit', '-q', '-m', 'integration tip');
    // Zero commits: the task branch is the integration tip.
    git('checkout', '-q', '-b', 'task');
    featureDir = join(repo, 'features', 'task');
    mkdirSync(featureDir, { recursive: true });
  });
  after(() => rmSync(repo, { recursive: true, force: true }));

  function launchSet(files: string[]) {
    const inFlight = [{ id: inFlightIssue, files, source: 'actual' as const }];
    const plan = { availableNow: [candidate.issue], queuedAfterDependencies: [], avoidRunningTogether: [], sharedSurfaceConflicts: [], needsTriage: [] };
    return selectLaunchSet(
      augmentPlanWithInFlight(plan, inFlight, new Map([[candidate.issue, candidate.predictedFiles]])),
      [{ id: candidate.issue, score: 1, touchSetKnown: true }],
      { freeSlots: 2, inFlight },
    );
  }
  function assertHeldByDeclaredFile(files: string[]) {
    const { launchNext, held } = launchSet(files);
    assert.deepEqual(launchNext, []);
    assert.equal(held[0]?.reason, 'conflicts_with_in_flight');
    assert.ok(held[0]?.detail.kind === 'conflicts_with_in_flight' && held[0].detail.taskId === inFlightIssue);
    assert.ok((held[0].detail as { files: string[] }).files.includes(sharedFile));
  }

  it('reproduces the offer from the touch set the mill recorded', () => {
    const recorded = fixture.incident.metadata.recordedTouchSet as { files: string[] };
    assert.deepEqual(launchSet(recorded.files).launchNext, [candidate.issue]);
  });

  it('holds the candidate behind a coder with zero commits', () => {
    writeFileSync(join(featureDir, 'plan.md'), `## Files to Modify\n\n${declaredFiles.map((file) => `- \`${file}\``).join('\n')}\n`);
    const result = computeInFlightTouchSet({ worktree: repo, featureDir, baseRef: 'integration' });
    assert.deepEqual(result.diffFiles, []);
    assert.equal(result.declaredSource, 'contract');
    assert.deepEqual(result.files, [...declaredFiles].sort());
    assertHeldByDeclaredFile(result.files);
  });

  it('still holds it from the packet prediction when no file list is declared', () => {
    writeFileSync(join(featureDir, 'plan.md'), '# Plan\n');
    writeFileSync(join(featureDir, 'task-packet.md'), `# Packet\n\nChange \`${sharedFile}\`.\n`);
    const result = computeInFlightTouchSet({ worktree: repo, featureDir, baseRef: 'integration' });
    assert.equal(result.declaredSource, 'prediction');
    assertHeldByDeclaredFile(result.files);
  });
});
