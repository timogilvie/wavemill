/**
 * HOK-3679 journey: the real review gate CLI, with the reviewer's finish
 * ordered after the first batch snapshot that saw it running. Once the real
 * decision is computed, release the reviewer and wait for its tool verdict to
 * land, so this pass always walks its tasks with a stale snapshot.
 *
 * Completion signal: the fake agent's default_review writes a tool-source
 * reviewIterations entry to .review-result.json synchronously. Status flips
 * to "completed" only on a later monitor pass (HOK-3690), which cannot start
 * while this gate call is holding the current pass — so we poll the artifact
 * the agent itself writes.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const args = process.argv.slice(2);
const fakeRoot = process.env.FAKE_ROOT;
const installDir = process.env.JOURNEY_INSTALL_DIR;
if (!fakeRoot || !installDir) throw new Error('FAKE_ROOT and JOURNEY_INSTALL_DIR are required');

const readReviewResult = (stateDir: string): { status?: string; artifacts?: { reviewIterations?: Array<{ source?: string; verdict?: string }> } } | null => {
  try {
    return JSON.parse(readFileSync(join(stateDir, '.review-result.json'), 'utf8'));
  } catch {
    return null;
  }
};

const reviewHasToolVerdict = (stateDir: string): boolean => {
  const data = readReviewResult(stateDir);
  const iterations = data?.artifacts?.reviewIterations;
  if (!Array.isArray(iterations)) return false;
  return iterations.some((entry) => entry?.source === 'tool' && typeof entry?.verdict === 'string');
};

const batchIndex = args.indexOf('--batch');
const entries: { stateDir: string }[] = batchIndex < 0 ? [] : JSON.parse(readFileSync(args[batchIndex + 1], 'utf8'));
const running = entries.find((entry) => readReviewResult(entry.stateDir)?.status === 'running' && !reviewHasToolVerdict(entry.stateDir));

const real = spawnSync(process.execPath, [
  '--experimental-strip-types', '--no-warnings', join(installDir, 'tools/review-gate-remediation-cli.ts'), ...args,
], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });

const release = join(fakeRoot, 'review-snapshot-taken');
if (running && !existsSync(release)) {
  writeFileSync(release, '');
  const deadline = Date.now() + 300_000;
  while (!reviewHasToolVerdict(running.stateDir) && Date.now() < deadline) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
  }
  if (reviewHasToolVerdict(running.stateDir)) writeFileSync(join(fakeRoot, 'review-finished-mid-pass'), '');
}

process.stdout.write(real.stdout);
process.stderr.write(real.stderr);
process.exitCode = real.status ?? 1;
