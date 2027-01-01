/**
 * HOK-3787 — pre-publish CI check unit tests for tools/publish-stage-head.ts.
 *
 * Exercises the exit-14 pre-publish-ci-check-failed path and the fail-closed
 * behaviour when the check script's exit status is unexpected. Runs the CLI
 * in a subprocess with a controlled temporary worktree whose
 * `tests/run-ci-required.sh` is a one-shot stub driven by env vars.
 *
 * Also includes HOK-3782 regression tests (REQ-F7): each of the five
 * remediation rounds from the multi-shard-failure incident is replayed using
 * the fixture's failing-suite lists to verify that publish-stage-head exits 14
 * for every round that would have been refused by the pre-publish check.
 */

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, chmodSync, readFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, it } from 'node:test';
import os from 'node:os';

const PUBLISH_CLI = join(dirname(fileURLToPath(import.meta.url)), 'publish-stage-head.ts');

function makeStubWorktree(scriptBody: string, configJson: string): string {
  const dir = mkdtempSync(join(os.tmpdir(), 'hok3787-publish-cli-'));
  mkdirSync(join(dir, 'tests'), { recursive: true });
  writeFileSync(join(dir, '.wavemill-config.json'), configJson, 'utf-8');
  const scriptPath = join(dir, 'tests', 'run-ci-required.sh');
  writeFileSync(scriptPath, scriptBody, 'utf-8');
  chmodSync(scriptPath, 0o755);
  return dir;
}

function runPublishCli(worktree: string, extraEnv: Record<string, string> = {}): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(
    'npx',
    [
      'tsx',
      PUBLISH_CLI,
      '--worktree', worktree,
      '--branch', 'task/hok3787-stub',
      '--state-dir', worktree,
      '--issue', 'HOK-FIXTURE-3787',
      '--stage', 'ready',
      '--kind', 'remediation',
    ],
    {
      encoding: 'utf-8',
      env: { ...process.env, ...extraEnv },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

/** HOK-3801: a real git fixture (bare remote + work repo) so the CLI's
 *  already-published fast path can be exercised against a genuine remote. */
function makeGitFixture(branch: string): { dir: string; repoDir: string; remoteDir: string; headSha: string } {
  const dir = mkdtempSync(join(os.tmpdir(), 'hok3801-publish-cli-'));
  const remoteDir = join(dir, 'origin.git');
  const repoDir = join(dir, 'work');
  execFileSync('git', ['init', '--bare', remoteDir], { encoding: 'utf-8' });
  execFileSync('git', ['init', repoDir], { encoding: 'utf-8' });
  git(repoDir, ['config', 'user.email', 'test@example.com']);
  git(repoDir, ['config', 'user.name', 'Publish Stage Head Test']);
  git(repoDir, ['remote', 'add', 'origin', remoteDir]);
  writeFileSync(join(repoDir, 'base.txt'), 'base\n', 'utf-8');
  git(repoDir, ['add', 'base.txt']);
  git(repoDir, ['commit', '-m', 'base']);
  git(repoDir, ['switch', '-c', branch]);
  const headSha = git(repoDir, ['rev-parse', 'HEAD']);
  mkdirSync(join(repoDir, 'tests'), { recursive: true });
  return { dir, repoDir, remoteDir, headSha };
}

/** A pre-publish check stub that would fail the test if it ever ran. */
const CI_CHECK_SHOULD_NOT_RUN = `#!/usr/bin/env bash
set -euo pipefail
touch "$(dirname "$0")/.ran"
exit 1
`;

let tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
  tempDirs = [];
});

describe('publish-stage-head pre-publish CI check (HOK-3787)', () => {
  it('exits 14 with pre-publish-ci-check-failed when the check script exits 1 with failing suites', () => {
    const script = `#!/usr/bin/env bash
set -euo pipefail
printf '{"ok":false,"failures":["unit-shard-2","shell-shard-1"]}\\n'
exit 1
`;
    const config = JSON.stringify({ relatedTests: { maxLocalCiSeconds: 120 } });
    const worktree = makeStubWorktree(script, config);
    tempDirs.push(worktree);

    const r = runPublishCli(worktree);
    assert.equal(r.status, 14, `expected exit 14, got ${r.status}\nstderr: ${r.stderr}`);
    const payload = JSON.parse(r.stdout.trim().split('\n').pop() ?? '{}');
    assert.equal(payload.ok, false);
    assert.equal(payload.reason, 'pre-publish-ci-check-failed');
    assert.deepEqual(payload.failures, ['unit-shard-2', 'shell-shard-1']);
    assert.match(payload.message, /failing suite\(s\): unit-shard-2, shell-shard-1/);
  });

  it('reads the failing suites from a check whose output exceeds the pipe buffer (no ENOBUFS)', () => {
    const script = `#!/usr/bin/env bash
head -c 3145728 /dev/zero | tr '\\0' 'x'
printf '\\n{"ok":false,"failures":["unit-shard-4"]}\\n'
exit 1
`;
    const config = JSON.stringify({ relatedTests: { maxLocalCiSeconds: 120 } });
    const worktree = makeStubWorktree(script, config);
    tempDirs.push(worktree);

    const r = runPublishCli(worktree);
    assert.equal(r.status, 14, `expected exit 14, got ${r.status}\nstderr: ${r.stderr}`);
    const payload = JSON.parse(r.stdout.trim().split('\n').pop() ?? '{}');
    assert.equal(payload.reason, 'pre-publish-ci-check-failed');
    assert.deepEqual(payload.failures, ['unit-shard-4']);
    assert.doesNotMatch(payload.message, /ENOBUFS|could not run/);
  });

  it('exits 14 with empty failures when the check exits 1 but emits no parseable JSON', () => {
    const script = `#!/usr/bin/env bash
echo 'not-json output'
exit 1
`;
    const config = JSON.stringify({ relatedTests: { maxLocalCiSeconds: 120 } });
    const worktree = makeStubWorktree(script, config);
    tempDirs.push(worktree);

    const r = runPublishCli(worktree);
    assert.equal(r.status, 14, `expected exit 14, got ${r.status}`);
    const payload = JSON.parse(r.stdout.trim().split('\n').pop() ?? '{}');
    assert.equal(payload.reason, 'pre-publish-ci-check-failed');
    assert.deepEqual(payload.failures, []);
    assert.match(payload.message, /unknown failures/);
  });

  it('fails closed with exit 14 on an unexpected check exit status (e.g. 127)', () => {
    const script = `#!/usr/bin/env bash
echo 'simulated unexpected exit'
exit 127
`;
    const config = JSON.stringify({ relatedTests: { maxLocalCiSeconds: 120 } });
    const worktree = makeStubWorktree(script, config);
    tempDirs.push(worktree);

    const r = runPublishCli(worktree);
    assert.equal(r.status, 14, `expected exit 14 on unexpected status, got ${r.status}\nstderr: ${r.stderr}`);
    const payload = JSON.parse(r.stdout.trim().split('\n').pop() ?? '{}');
    assert.equal(payload.reason, 'pre-publish-ci-check-failed');
    assert.match(payload.message, /exited unexpectedly with status 127/);
  });
});

describe('publish-stage-head HOK-3782 regression — multi-shard-failure (REQ-F7)', () => {
  // Load the incident fixture so the test cases are driven by the documented
  // scenario, not hand-typed values.  Reading a .json fixture is not a
  // source-text assertion (HOK-3237 guards .ts/.sh/.js, not .json).
  const fixturePath = resolve(
    dirname(fileURLToPath(import.meta.url)),
    '../tests/fixtures/incident-replay/real/hok-3782-multi-shard-failure.json',
  );
  const fixture = JSON.parse(readFileSync(fixturePath, 'utf-8')) as {
    incident: { metadata: { failedSuites: string[] } };
  };

  // Rounds 1–4 of the HOK-3782 incident each pushed a head with at least one
  // failing suite.  The pre-publish check would have refused each of them with
  // exit 14.  Round 5 (index 4) was all-green and must NOT be refused.
  const roundFailures: Array<[string, string[]]> = [
    ['round 1 (preflight / CLAUDE.md size)', ['preflight']],
    ['round 2 (unit-shard-2)', ['unit-shard-2']],
    ['round 3 (unit-shard-4)', ['unit-shard-4']],
    ['round 4 (unit-shard-6)', ['unit-shard-6']],
  ];

  for (const [label, failures] of roundFailures) {
    it(`exits 14 for ${label} from fixture.incident.metadata.failedSuites`, () => {
      // Verify the fixture drives the test: every failure in this round must
      // appear in the fixture's failedSuites list.
      for (const suite of failures) {
        assert.ok(
          fixture.incident.metadata.failedSuites.includes(suite),
          `suite "${suite}" not in fixture failedSuites — update the round list if the fixture changed`,
        );
      }

      const script = [
        '#!/usr/bin/env bash',
        `printf '{"ok":false,"failures":${JSON.stringify(failures)}}\\n'`,
        'exit 1',
      ].join('\n') + '\n';
      const config = JSON.stringify({ relatedTests: { maxLocalCiSeconds: 1500 } });
      const worktree = makeStubWorktree(script, config);
      tempDirs.push(worktree);

      const r = runPublishCli(worktree);
      assert.equal(
        r.status,
        14,
        `${label}: expected exit 14, got ${r.status}\nstdout: ${r.stdout}\nstderr: ${r.stderr}`,
      );
      const payload = JSON.parse(r.stdout.trim().split('\n').pop() ?? '{}');
      assert.equal(payload.reason, 'pre-publish-ci-check-failed');
      assert.deepEqual(payload.failures, failures);
    });
  }

  it('does not exit 14 for round 5 (all suites pass)', () => {
    // Round 5: the agent fixed everything; the check exits 0 and publish proceeds.
    // We only verify that exit 14 is NOT returned — the subsequent publishStageHead
    // call will fail for other reasons (no real git repo) but that is expected.
    const script = [
      '#!/usr/bin/env bash',
      "printf '{\"ok\":true,\"failures\":[]}\\n'",
      'exit 0',
    ].join('\n') + '\n';
    const config = JSON.stringify({ relatedTests: { maxLocalCiSeconds: 1500 } });
    const worktree = makeStubWorktree(script, config);
    tempDirs.push(worktree);

    const r = runPublishCli(worktree);
    assert.notEqual(
      r.status,
      14,
      `round 5 should NOT be refused by the pre-publish check; got exit 14\nstdout: ${r.stdout}`,
    );
  });
});

describe('publish-stage-head already-published fast path (HOK-3801)', () => {
  it('never starts the pre-publish CI check for a remediation head already on the remote', () => {
    // protects: HOK-3786/HOK-3768 — a remediation head re-published on every
    // monitor pass burned ~29 minutes per pass running run-ci-required.sh for
    // a head that was already on the remote.
    const branch = 'task/hok3801-already-published';
    const fixture = makeGitFixture(branch);
    tempDirs.push(fixture.dir);
    git(fixture.repoDir, ['push', '-u', 'origin', branch]);
    writeFileSync(join(fixture.repoDir, 'tests', 'run-ci-required.sh'), CI_CHECK_SHOULD_NOT_RUN, 'utf-8');
    chmodSync(join(fixture.repoDir, 'tests', 'run-ci-required.sh'), 0o755);
    writeFileSync(join(fixture.repoDir, '.wavemill-config.json'), JSON.stringify({ relatedTests: { maxLocalCiSeconds: 120 } }), 'utf-8');

    const result = spawnSync('npx', [
      'tsx', PUBLISH_CLI,
      '--worktree', fixture.repoDir,
      '--branch', branch,
      '--state-dir', fixture.repoDir,
      '--issue', 'HOK-FIXTURE-3801',
      '--stage', 'ready',
      '--kind', 'remediation',
    ], { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] });

    assert.equal(result.status, 0, `expected exit 0, got ${result.status}\nstderr: ${result.stderr}`);
    const payload = JSON.parse(result.stdout.trim().split('\n').pop() ?? '{}');
    assert.equal(payload.ok, true);
    assert.equal(payload.outcome, 'reused');
    assert.equal(payload.localSha, fixture.headSha);
    assert.equal(
      existsSync(join(fixture.repoDir, 'tests', '.ran')),
      false,
      'the pre-publish CI check must never start for an already-published head',
    );
  });

  it('still refuses a stale --expected-sha even when the head is already on the remote', () => {
    // protects: the already-published fast path must not bypass
    // publishStageHead's expected-SHA check by building its own result
    // object — it only decides whether the CI check runs; the actual
    // publish, including this validation, always goes through the one seam.
    const branch = 'task/hok3801-stale-expected-sha';
    const fixture = makeGitFixture(branch);
    tempDirs.push(fixture.dir);
    git(fixture.repoDir, ['push', '-u', 'origin', branch]);

    const result = spawnSync('npx', [
      'tsx', PUBLISH_CLI,
      '--worktree', fixture.repoDir,
      '--branch', branch,
      '--state-dir', fixture.repoDir,
      '--issue', 'HOK-FIXTURE-3801',
      '--stage', 'ready',
      '--kind', 'remediation',
      '--expected-sha', 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef',
    ], { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] });

    assert.equal(result.status, 11, `expected exit 11 (stale-reviewed-sha), got ${result.status}\nstderr: ${result.stderr}`);
    const payload = JSON.parse(result.stdout.trim().split('\n').pop() ?? '{}');
    assert.equal(payload.ok, false);
    assert.equal(payload.reason, 'stale-reviewed-sha');
  });

  it('still runs the pre-publish CI check for a genuinely new (unpushed) remediation head', () => {
    const branch = 'task/hok3801-not-yet-published';
    const fixture = makeGitFixture(branch);
    tempDirs.push(fixture.dir);
    // No push: the branch only exists locally, so the head is not on the remote.
    writeFileSync(join(fixture.repoDir, 'tests', 'run-ci-required.sh'), CI_CHECK_SHOULD_NOT_RUN, 'utf-8');
    chmodSync(join(fixture.repoDir, 'tests', 'run-ci-required.sh'), 0o755);
    writeFileSync(join(fixture.repoDir, '.wavemill-config.json'), JSON.stringify({ relatedTests: { maxLocalCiSeconds: 120 } }), 'utf-8');

    const result = spawnSync('npx', [
      'tsx', PUBLISH_CLI,
      '--worktree', fixture.repoDir,
      '--branch', branch,
      '--state-dir', fixture.repoDir,
      '--issue', 'HOK-FIXTURE-3801',
      '--stage', 'ready',
      '--kind', 'remediation',
    ], { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] });

    assert.equal(result.status, 14, `expected exit 14 (check ran and failed), got ${result.status}\nstderr: ${result.stderr}`);
    assert.equal(
      existsSync(join(fixture.repoDir, 'tests', '.ran')),
      true,
      'the pre-publish CI check must still run for a head not yet on the remote',
    );
  });
});

describe('recordRemediationHandoff via publish-stage-head (HOK-3801 regression)', () => {
  it('a second publish of an unchanged, already-published head does not corrupt the recorded handoff head', () => {
    // protects: the already-published fast path used to call
    // recordRemediationHandoff(stateDir, '') — an empty placeholder instead
    // of the real local SHA — overwriting a correctly-recorded
    // remediationLaunchHead with '' and reviving the advanced-repeat bug the
    // handoff record exists to prevent.
    const branch = 'task/hok3801-handoff-head';
    const fixture = makeGitFixture(branch);
    tempDirs.push(fixture.dir);
    // The remediation agent launched at fixture.headSha, then committed a fix —
    // give the branch a second commit so there is a real "launched from" head
    // distinct from the head that actually gets published.
    const launchHead = fixture.headSha;
    writeFileSync(join(fixture.repoDir, 'fix.txt'), 'fix\n', 'utf-8');
    git(fixture.repoDir, ['add', 'fix.txt']);
    git(fixture.repoDir, ['commit', '-m', 'remediation fix']);
    const publishedHead = git(fixture.repoDir, ['rev-parse', 'HEAD']);
    writeFileSync(join(fixture.repoDir, 'tests', 'run-ci-required.sh'), [
      '#!/usr/bin/env bash',
      "printf '{\"ok\":true,\"failures\":[]}\\n'",
      'exit 0',
    ].join('\n') + '\n', 'utf-8');
    chmodSync(join(fixture.repoDir, 'tests', 'run-ci-required.sh'), 0o755);
    writeFileSync(join(fixture.repoDir, '.wavemill-config.json'), JSON.stringify({ relatedTests: { maxLocalCiSeconds: 120 } }), 'utf-8');
    // Seed a running ready-remediation result with the stale launch head, as
    // if the remediation agent launched from fixture.headSha and then committed.
    const readyResultPath = join(fixture.repoDir, '.ready-result.json');
    writeFileSync(readyResultPath, JSON.stringify({
      schemaVersion: '1.0', stage: 'ready', status: 'running', agent: 'ready', model: 'ready',
      startedAt: '2026-12-30T00:00:00.000Z',
      artifacts: { type: 'ready', remediationLaunchHead: launchHead },
    }), 'utf-8');

    const runOnce = () => spawnSync('npx', [
      'tsx', PUBLISH_CLI,
      '--worktree', fixture.repoDir,
      '--branch', branch,
      '--state-dir', fixture.repoDir,
      '--issue', 'HOK-FIXTURE-3801',
      '--stage', 'ready',
      '--kind', 'remediation',
    ], { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] });

    // Pass 1: head not yet on the remote — publishes and records the handoff.
    const first = runOnce();
    assert.equal(first.status, 0, `pass 1: expected exit 0, got ${first.status}\nstderr: ${first.stderr}`);
    const afterFirst = JSON.parse(readFileSync(readyResultPath, 'utf-8'));
    assert.equal(afterFirst.artifacts.remediationHandedOffHead, publishedHead);

    // Pass 2: same head, already on the remote — the fast path must record
    // the real published head, not an empty placeholder.
    const second = runOnce();
    assert.equal(second.status, 0, `pass 2: expected exit 0, got ${second.status}\nstderr: ${second.stderr}`);
    const secondPayload = JSON.parse(second.stdout.trim().split('\n').pop() ?? '{}');
    assert.equal(secondPayload.outcome, 'reused');
    const afterSecond = JSON.parse(readFileSync(readyResultPath, 'utf-8'));
    assert.equal(
      afterSecond.artifacts.remediationHandedOffHead,
      publishedHead,
      'remediationHandedOffHead must stay the real published head, never be overwritten with an empty placeholder',
    );
  });
});
