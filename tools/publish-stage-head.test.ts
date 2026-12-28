/**
 * HOK-3787 — pre-publish CI check unit tests for tools/publish-stage-head.ts.
 *
 * Exercises the exit-14 pre-publish-ci-check-failed path and the fail-closed
 * behaviour when the check script's exit status is unexpected. Runs the CLI
 * in a subprocess with a controlled temporary worktree whose
 * `tests/run-ci-required.sh` is a one-shot stub driven by env vars.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, chmodSync } from 'node:fs';
import { dirname, join } from 'node:path';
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
