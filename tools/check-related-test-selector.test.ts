import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkGuardSource, runSourceGuard } from './lib/source-guard.ts';
import { RELATED_TEST_SELECTOR_GUARD } from '../shared/lib/related-test-selector-guard.ts';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const patternsOf = (file: string, source: string) =>
  checkGuardSource(RELATED_TEST_SELECTOR_GUARD, file, source).map((f) => f.pattern);

describe('check-related-test-selector guard (HOK-3687)', () => {
  it('fires on the deleted run-related.sh ts-dep ceiling', () => {
    const source = 'if [[ "$reason" != "ts-dep" ]]; then FOCUSED_LINES+=("$row"); fi\n';
    assert.deepEqual(patternsOf('tests/run-related.sh', source), ['reason-kind-filter']);
  });

  it('fires on a jq or TypeScript reason filter', () => {
    assert.deepEqual(patternsOf('tests/other.sh', `jq '.tests[] | select(.reason == "shell-dep")' plan.json\n`), ['reason-kind-filter']);
    assert.deepEqual(patternsOf('tools/x.ts', "const kept = rows.filter((t) => t.reason.startsWith('shell-dep'));\n"), ['reason-kind-filter']);
    assert.deepEqual(patternsOf('tools/x.ts', "if ('ts-dep' === row.reason) skip();\n"), ['reason-kind-filter']);
  });

  it('fires on the deleted maxLocalTests count cap', () => {
    assert.deepEqual(patternsOf('tools/x.ts', 'const cap = config.maxLocalTests;\n'), ['max-local-tests']);
  });

  it('does not fire on printing the reason', () => {
    assert.deepEqual(patternsOf('tests/run-related.sh', `printf '  [%s] %s\\n' "$reason" "$p"\n`), []);
  });

  it('honours the suppression marker', () => {
    const source = '# allow-related-test-selector: report only\n[[ "$reason" == "ts-dep" ]] && echo ts\n';
    assert.deepEqual(patternsOf('tools/report.sh', source), []);
  });

  it('finds nothing in the repository', () => {
    const result = runSourceGuard(RELATED_TEST_SELECTOR_GUARD, repoRoot);
    assert.deepEqual(result.findings, []);
    assert.ok(result.scannedFiles > 0);
  });
});
