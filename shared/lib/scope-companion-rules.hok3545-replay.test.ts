/**
 * HOK-3545 replay: HOK-3480's review loop on the scope guard.
 *
 * HOK-3480 declared its files under `### Key Files`, which the task contract
 * did not read, so the review scope guard had no declared scope. Each of five
 * reviews edited one file the change needed, was refused, and exited without
 * a verdict. The oracle: the Key Files are declared scope, the four invariant
 * companions are admitted by their rule, and the one non-companion edit is
 * refused so it becomes a `scope-violation` finding routed to coding.
 */
import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { decideReviewGateRemediation, type ReviewGateFinding } from './review-gate-remediation.ts';
import { admitCompanionPaths } from './scope-companion-rules.ts';
import { assessDeclaredScope } from './task-contract.ts';

const FIXTURE_DIR = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  'tests',
  'fixtures',
  'incident-replay',
  'real',
  'hok3545-scope-loop',
);

interface ReviewRound {
  review: number;
  changedPaths: string[];
  addedLines: Record<string, string[]>;
  refused: string[];
  expect: string;
}

const rounds = (JSON.parse(readFileSync(join(FIXTURE_DIR, 'review-rounds.json'), 'utf-8')) as { rounds: ReviewRound[] }).rounds;

test('HOK-3480 packet Key Files are the declared scope', () => {
  const featureDir = mkdtempSync(join(tmpdir(), 'hok3545-replay-'));
  try {
    copyFileSync(join(FIXTURE_DIR, 'task-packet-key-files.md'), join(featureDir, 'task-packet-details.md'));
    assert.deepEqual(assessDeclaredScope(featureDir), {
      ok: true,
      source: 'task-packet-details.md#files',
      paths: [
        'shared/schemas/workflow-decision.schema.json',
        'shared/lib/workflow-classifier.ts',
        'shared/lib/workflow-example-store.ts',
        'tools/prompts/workflow-classifier.md',
        'tools/workflow-shadow-report.ts',
        'tools/get-backlog.ts',
        'shared/fixtures/workflow-gold-labels.json',
      ],
    });
  } finally {
    rmSync(featureDir, { recursive: true, force: true });
  }
});

for (const round of rounds) {
  test(`HOK-3480 review ${round.review}: ${round.expect === 'finding' ? 'refused path becomes a finding' : `admitted by ${round.expect}`}`, () => {
    const admitted = admitCompanionPaths(round.refused, {
      changedPaths: [...round.changedPaths, ...round.refused],
      addedLines: new Map(Object.entries(round.addedLines)),
      allowlistEdits: new Map(),
    });
    if (round.expect === 'finding') {
      assert.deepEqual(admitted, []);
      const findings: ReviewGateFinding[] = round.refused.map((path) => ({
        category: 'scope-violation',
        offendingPath: path,
        message: 'the new workflow needs a row in the definitions table',
      }));
      const decision = decideReviewGateRemediation({
        stage: 'review',
        stateDir: '/tmp/hok3545-replay',
        headSha: 'replay',
        verdict: 'not_ready',
        findings,
        artifact: { kind: 'review-result', identity: `hok3545-review-${round.review}` },
      });
      assert.equal(decision.disposition, 'code-failure');
      return;
    }
    assert.deepEqual(
      admitted,
      [...round.refused].sort().map((path) => ({ path, ruleId: round.expect })),
    );
  });
}

test('HOK-3480 review 5 stop record names the path the condition-markers rule now admits', () => {
  const marker = JSON.parse(readFileSync(join(FIXTURE_DIR, 'review-5-scope-stop.json'), 'utf-8')) as {
    detail: { offendingPaths: string[] };
  };
  const round = rounds.find((entry) => entry.review === 5);
  assert.ok(round);
  assert.deepEqual(marker.detail.offendingPaths, round.refused);
});
