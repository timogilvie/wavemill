import assert from 'node:assert/strict';
import test from 'node:test';
import { checkpointReason, chooseCoverage, focusedJourneys, readFullRun, readRisk } from './rework-risk-journeys.ts';

const headSha = 'a'.repeat(40);
const subject = { repo: 'timogilvie/wavemill', repoId: '42', pr: 7, headSha };
const signal = {
  schema: 'hokusai.rework-risk.ci/v1', repository_id: '42', pr_number: 7, head_sha: headSha,
  status: 'scored', probability: 0.08, risk_band: 'top_decile', model_version: 'rework-risk/0.3.0',
};

function check(overrides: Record<string, unknown> = {}) {
  return {
    name: 'Rework Risk', head_sha: headSha, app: { id: 6256934 }, status: 'completed', conclusion: 'neutral',
    output: { text: ['```json', JSON.stringify({ ...signal, ...overrides }), '```'].join('\n') },
  };
}

test('accepts only a completed advisory score from the installed App on the current PR head', () => {
  assert.equal(readRisk([check()], subject), 'high');
  assert.equal(readRisk([check({ risk_band: 'below_top_decile' })], subject), 'low');
  for (const other of [
    { ...check(), app: { id: 99 } },
    { ...check(), head_sha: 'b'.repeat(40) },
    { ...check(), status: 'in_progress' },
    check({ head_sha: 'b'.repeat(40) }),
    check({ repository_id: '99' }),
    check({ pr_number: 8 }),
    check({ schema: 'hokusai.rework-risk.ci/v2' }),
    { ...check(), output: { text: '```json\nbroken\n```' } },
  ]) assert.equal(readRisk([other], subject), null);
});

test('unscored, malformed and duplicate current outcomes cannot enable reduced coverage', () => {
  assert.equal(readRisk([check({ status: 'unscored' })], subject), 'unavailable');
  assert.equal(readRisk([check({ status: 'abstained' })], subject), 'unavailable');
  assert.equal(readRisk([check({ risk_band: 'unknown' })], subject), 'unavailable');
  assert.equal(readRisk([check({ probability: 8 })], subject), 'unavailable');
  assert.equal(readRisk([check(), check()], subject), 'unavailable');
});

const input = {
  fullByEvent: false, legacyFull: true, eligible: true, critical: false, docsOnly: false,
  complete: true, mode: 'shadow', risk: 'low',
} as const;

test('shadow mode expands high-risk changes and records which low-risk changes could run focused', () => {
  assert.deepEqual(chooseCoverage({ ...input, risk: 'high', legacyFull: false }),
    { coverage: 'full', candidate: 'full', reason: 'high risk for this commit' });
  assert.deepEqual(chooseCoverage(input),
    { coverage: 'full', candidate: 'focused', reason: 'low risk with focused coverage in shadow mode' });
  assert.equal(chooseCoverage({ ...input, legacyFull: false }).coverage, 'none');
  assert.equal(chooseCoverage({ ...input, mode: 'focused' }).coverage, 'focused');
});

test('critical paths and full-suite events override scores, while unavailable scores honor existing coverage', () => {
  for (const override of [{ fullByEvent: true }, { critical: true }]) {
    assert.equal(chooseCoverage({ ...input, ...override, legacyFull: false, mode: 'focused' }).coverage, 'full');
  }
  for (const override of [{ risk: 'unavailable' as const }, { eligible: false }, { complete: false }, { mode: 'off' }]) {
    assert.equal(chooseCoverage({ ...input, mode: 'focused', ...override }).coverage, 'full');
    assert.equal(chooseCoverage({ ...input, mode: 'focused', legacyFull: false, ...override }).coverage, 'none');
  }
  assert.equal(chooseCoverage({ ...input, risk: 'high', docsOnly: true, legacyFull: false }).coverage, 'none');
});

test('focused coverage includes the canonical happy path and safe, changed journey names', () => {
  assert.deepEqual(focusedJourneys(['tests/journeys/happy-path.journey.sh', 'tests/journeys/ready-after-review.journey.sh',
    'tests/journeys/harness.sh', 'tests/journeys/--flag.journey.sh', 'unrelated/happy.journey.sh']),
  ['happy-path', 'ready-after-review']);
});

const NOW = Date.parse('2026-12-30T12:00:00Z');
const hoursAgo = (hours: number) => new Date(NOW - hours * 3_600_000).toISOString();
const shard = (n: number, conclusion: string | null = 'success', overrides: Record<string, unknown> = {}) => ({
  id: n, name: `Golden Journey (shard ${n}/29)`, status: conclusion ? 'completed' : 'in_progress', conclusion,
  started_at: hoursAgo(1), ...overrides,
});
const skipped = { id: 1, name: 'Golden Journey (shard {{ matrix.shard }}/29)', status: 'completed', conclusion: 'skipped' };
const required = { id: 2, name: 'Golden Journeys', status: 'completed', conclusion: 'success' };

test('paused mode skips journeys for PRs, even on critical paths, and keeps full-suite events', () => {
  const paused = { ...input, mode: 'paused', pausable: true };
  assert.equal(chooseCoverage(paused).coverage, 'none');
  assert.equal(chooseCoverage({ ...paused, critical: true, risk: 'high' }).coverage, 'none');
  assert.equal(chooseCoverage({ ...paused, checkpoint: 'due' }).coverage, 'full');
  assert.equal(chooseCoverage({ ...paused, fullByEvent: true }).coverage, 'full');
  assert.equal(chooseCoverage({ ...paused, pausable: false }).coverage, 'full');
  assert.equal(chooseCoverage({ ...input, critical: true, pausable: true }).coverage, 'full');
});

test('a full run is read from its shards, not from the required check that also passes when skipped', () => {
  assert.equal(readFullRun([skipped, required]), null);
  assert.equal(readFullRun([shard(1), shard(2), required])?.result, 'passed');
  assert.equal(readFullRun([shard(1), shard(2, null)])?.result, 'pending');
  assert.equal(readFullRun([shard(1, 'failure'), shard(2, null)])?.result, 'failed');
  assert.equal(readFullRun([shard(1, 'cancelled')])?.result, 'failed');
  assert.equal(readFullRun([shard(1, 'success', { id: 9 }), shard(1, 'failure')])?.result, 'passed');
});

test('a checkpoint is due after ten merges, after a day, or after a failure', async () => {
  const shas = Array.from({ length: 12 }, (_, i) => String(i).padStart(40, '0'));
  const reason = (fullAt: number, checks: ReturnType<typeof shard>[]) => checkpointReason(
    shas, async (sha) => sha === shas[fullAt] ? checks : [skipped, required], NOW);
  assert.equal(await reason(0, [shard(1)]), null);
  assert.equal(await reason(8, [shard(1)]), null, 'this is the ninth merge since the full run');
  assert.match(await reason(9, [shard(1)]) ?? '', /no full run/, 'this is the tenth');
  assert.match(await reason(3, [shard(1, 'success', { started_at: hoursAgo(25) })]) ?? '', /24 hours/);
  assert.match(await reason(3, [shard(1, 'success', { started_at: null })]) ?? '', /24 hours/);
  assert.match(await reason(3, [shard(1, 'failure')]) ?? '', /failed/);
  assert.equal(await reason(3, [shard(1, null)]), null, 'a run in progress is not repeated');
  assert.match(await checkpointReason(shas, async () => { throw new Error('HTTP 500'); }, NOW) ?? '', /could not read/);
});
