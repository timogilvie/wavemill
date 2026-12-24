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
