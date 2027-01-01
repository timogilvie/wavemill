import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import assert from 'node:assert/strict';
import { runSourceGuard } from '../../tools/lib/source-guard.ts';
import { REVIEW_VERDICT_SOURCE_GUARD } from './review-verdict-source-guard.ts';

test('review verdict source guard rejects copied verdict and jq gate fixtures', () => {
  const root = mkdtempSync(join(tmpdir(), 'review-verdict-guard-'));
  try {
    execFileSync('git', ['init', '-q'], { cwd: root });
    mkdirSync(join(root, 'shared/lib'), { recursive: true });
    writeFileSync(join(root, 'shared/lib/bad.sh'), 'jq -r ".verdict == \\"ready\\" and .blockerCount == 0" result.json\n');
    writeFileSync(join(root, 'shared/lib/side.ts'), 'const path = ".review-analysis-findings.json";\n');
    writeFileSync(join(root, 'shared/lib/copied.ts'), 'if (reviewResult.verdict === "ready") return true;\n');
    writeFileSync(join(root, 'shared/lib/review-engine.ts'), 'const slots = { TASK_REQUIREMENTS: context.taskPacket };\n');
    execFileSync('git', ['add', '.'], { cwd: root });
    const result = runSourceGuard(REVIEW_VERDICT_SOURCE_GUARD, root);
    assert.equal(result.ok, false);
    assert.equal(result.findings.length, 4);
    assert.ok(result.findings.some((finding) => finding.pattern === 'raw-review-requirements'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('review verdict source guard rejects a second finding mapper and jq openBlockers formatting', () => {
  const root = mkdtempSync(join(tmpdir(), 'review-verdict-guard-'));
  try {
    execFileSync('git', ['init', '-q'], { cwd: root });
    mkdirSync(join(root, 'shared/lib'), { recursive: true });
    writeFileSync(join(root, 'shared/lib/mapper.ts'), 'function buildFindingRecords(review) { return []; }\n');
    writeFileSync(join(root, 'shared/lib/renamed.ts'), 'const all = [...(review.codeReviewFindings ?? []), ...(review.uiFindings ?? [])];\n');
    writeFileSync(join(root, 'shared/lib/fmt.sh'), `jq -r '.openBlockers[] | "\\(.id) \\(.location)"' result.json\n`);
    writeFileSync(join(root, 'shared/lib/commented.ts'), '// function buildFindingRecords() {}\n');
    writeFileSync(join(root, 'shared/lib/allowed.sh'), `jq -r '.openBlockers[] | .id' r.json # allow-review-verdict-source: fixture\n`);
    execFileSync('git', ['add', '.'], { cwd: root });
    const result = runSourceGuard(REVIEW_VERDICT_SOURCE_GUARD, root);
    assert.equal(result.ok, false);
    assert.deepEqual(result.findings.map((finding) => finding.pattern).sort(),
      ['jq-openblockers-field-format', 'second-review-finding-mapper', 'second-review-finding-mapper']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
