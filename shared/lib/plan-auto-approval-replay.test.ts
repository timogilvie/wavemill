/**
 * Replay fixture for the oversight-v1 plan-approval rule (HOK-3688).
 *
 * The fixture under tests/fixtures/plan-auto-approval-replay/ is a synthetic
 * corpus that covers all decision outcomes. The corpus was designed to reflect
 * the real Dec-1–15 calibration run, which replayed oversight-v1 against 41
 * archived plans and produced:
 *
 *   approved:         29  (were waiting a combined 138+ hours for a person)
 *   risk_high:         6  (High-risk label; 2 also oversized)
 *   digest_mismatch:   6  (packet changed after binding)
 *   size_over_limit:   0  (none oversized after controlling for risk_high)
 *
 * Full-corpus fixture exceeds the tracked-file size threshold (492 KB for 41
 * entries). The corpus below is synthetic but covers every decision branch.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { decidePlanAutoApproval, type PlanAutoApprovalInput } from './plan-auto-approval.ts';
import { estimateTaskSize, parseSizeSection, type TaskSizeLimits } from './task-size.ts';

const FIXTURE_BASE = join(import.meta.dirname ?? __dirname, '../../tests/fixtures/plan-auto-approval-replay');

const DEFAULT_LIMITS: TaskSizeLimits = {
  enabled: true,
  maxAddedLines: 800,
  maxFiles: 12,
  coreFiles: [],
  anchorCoreFile: '',
  maxCoreCompanions: 2,
};

function sha256(s: string): string {
  return createHash('sha256').update(s, 'utf-8').digest('hex');
}

function loadFixtureInput(fixtureDir: string): PlanAutoApprovalInput {
  const pphPath = join(fixtureDir, '.plan-packet-hash');
  const binding = JSON.parse(readFileSync(pphPath, 'utf-8')) as Record<string, unknown>;

  const packetFiles: string[] = [];
  const headerP = join(fixtureDir, 'task-packet-header.md');
  const detailsP = join(fixtureDir, 'task-packet-details.md');
  const singleP = join(fixtureDir, 'task-packet.md');
  if (existsSync(headerP) && existsSync(detailsP)) { packetFiles.push(headerP, detailsP); }
  if (existsSync(singleP)) packetFiles.push(singleP);
  const packetBytes = Buffer.concat(packetFiles.map((f) => readFileSync(f)));
  const packetText = packetBytes.toString('utf-8');
  const packetDigest = sha256(packetText);

  const planPath = join(fixtureDir, 'plan.md');
  const planDigest = existsSync(planPath) ? sha256(readFileSync(planPath, 'utf-8')) : null;

  let sizeEstimate = estimateTaskSize(packetText, { limits: DEFAULT_LIMITS });
  if (sizeEstimate.addedLines === null) {
    const recorded = parseSizeSection(packetText)?.addedLines ?? null;
    if (recorded !== null) sizeEstimate = { ...sizeEstimate, addedLines: recorded, linesSource: 'llm' };
  }

  return {
    mode: 'auto',
    inputsReady: true,
    packetText,
    packetDigest,
    planDigest,
    binding: binding as Record<string, string>,
    sizeLimits: DEFAULT_LIMITS,
    sizeEstimate,
  };
}

describe('plan-auto-approval replay (oversight-v1)', () => {
  it('fixture directory exists', () => {
    assert.ok(existsSync(FIXTURE_BASE), `fixture base not found: ${FIXTURE_BASE}`);
  });

  it('classifies every fixture entry with the expected outcome', () => {
    const slugs = readdirSync(FIXTURE_BASE).sort();
    assert.ok(slugs.length >= 10, `expected at least 10 fixture entries, got ${slugs.length}`);

    const counts = { approve: 0, risk_high: 0, size_over_limit: 0, digest_mismatch: 0, other: new Map<string, number>() };
    for (const slug of slugs) {
      const fixtureDir = join(FIXTURE_BASE, slug);
      const inp = loadFixtureInput(fixtureDir);
      const decision = decidePlanAutoApproval(inp);
      if (decision.approve) {
        counts.approve++;
      } else if (decision.reason === 'risk_high') {
        counts.risk_high++;
      } else if (decision.reason === 'size_over_limit') {
        counts.size_over_limit++;
      } else if (decision.reason === 'packet_digest_mismatch' || decision.reason === 'plan_digest_mismatch') {
        counts.digest_mismatch++;
      } else {
        counts.other.set(decision.reason, (counts.other.get(decision.reason) ?? 0) + 1);
      }
    }

    // These counts are the frozen oracle for this synthetic corpus.
    // For the actual Dec-1–15 calibration: 29 approved, 6 risk_high, 6 digest_mismatch, 0 size_over_limit.
    assert.equal(counts.approve, 6, `approve count`);
    assert.equal(counts.risk_high, 3, `risk_high count`);
    assert.equal(counts.size_over_limit, 1, `size_over_limit count`);
    assert.equal(counts.digest_mismatch, 2, `digest_mismatch count`);
    assert.equal(counts.other.size, 0, `unexpected reasons: ${JSON.stringify([...counts.other])}`);
  });

  it('a core-file prediction approves (core-path gate deleted)', () => {
    const inp = loadFixtureInput(join(FIXTURE_BASE, 'approve-core-file'));
    const decision = decidePlanAutoApproval(inp);
    assert.equal(decision.approve, true, 'core-file should approve with oversight-v1');
  });

  it('a missing risk label approves', () => {
    const inp = loadFixtureInput(join(FIXTURE_BASE, 'approve-no-risk'));
    const decision = decidePlanAutoApproval(inp);
    assert.equal(decision.approve, true);
  });

  it('a High-risk packet declines with risk_high', () => {
    const inp = loadFixtureInput(join(FIXTURE_BASE, 'high-1'));
    const decision = decidePlanAutoApproval(inp);
    assert.equal(decision.approve, false);
    assert.ok(!decision.approve && decision.reason === 'risk_high');
  });

  it('an oversized packet declines with size_over_limit', () => {
    const inp = loadFixtureInput(join(FIXTURE_BASE, 'size-over'));
    const decision = decidePlanAutoApproval(inp);
    assert.equal(decision.approve, false);
    assert.ok(!decision.approve && decision.reason === 'size_over_limit');
  });

  it('a digest-mismatch packet declines even when risk is High', () => {
    const inp = loadFixtureInput(join(FIXTURE_BASE, 'digest-mismatch-2'));
    const decision = decidePlanAutoApproval(inp);
    assert.equal(decision.approve, false);
    // Digest check runs before risk; reason is digest_mismatch
    assert.ok(!decision.approve && decision.reason === 'packet_digest_mismatch');
  });
});
