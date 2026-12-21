import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkGuardSource, runSourceGuard } from './lib/source-guard.ts';
import { LAUNCHABLE_ISSUE_GUARD } from '../shared/lib/launchable-issue-guard.ts';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const patternsOf = (file: string, source: string) =>
  checkGuardSource(LAUNCHABLE_ISSUE_GUARD, file, source).map((f) => f.pattern);

describe('check-launchable-issue guard (HOK-3717)', () => {
  it('fires on a filter_parent_issues call in a TypeScript file', () => {
    const source = 'const result = filter_parent_issues(issues);\n';
    assert.deepEqual(patternsOf('shared/lib/other.ts', source), ['filter-parent-issues-call']);
  });

  it('fires on an inline epic label check', () => {
    const source = 'const isEpic = issue.labels.some((l) => l.name === "epic");\n';
    assert.deepEqual(patternsOf('shared/lib/scoring.ts', source), ['inline-epic-label-filter']);
  });

  it('fires on an inline child state.type filter that references started', () => {
    const source = 'const open = child.state.type === "started";\n';
    assert.deepEqual(patternsOf('shared/lib/picker.ts', source), ['inline-child-type-filter']);
  });

  it('fires on an epic label filter with reversed operands', () => {
    const source = "if ('epic' === label.name) { skip(); }\n";
    assert.deepEqual(patternsOf('tools/score-issues.ts', source), ['inline-epic-label-filter']);
  });

  it('honours the suppression marker', () => {
    const source = [
      '// allow-launchable-issue: test fixture only',
      'const isEpic = issue.labels.some((l) => l.name === "epic");',
      '',
    ].join('\n');
    assert.deepEqual(patternsOf('shared/lib/other.ts', source), []);
  });

  it('does not fire on whole-line comments naming the forbidden shape', () => {
    const source = [
      '// inline-epic-label-filter is forbidden outside the predicate',
      '// filter_parent_issues was deleted; use emitBacklogRecords',
      '',
    ].join('\n');
    assert.deepEqual(patternsOf('shared/lib/notes.ts', source), []);
  });

  it('finds nothing in the repository', () => {
    const result = runSourceGuard(LAUNCHABLE_ISSUE_GUARD, repoRoot);
    assert.deepEqual(result.findings, []);
    assert.ok(result.scannedFiles > 0, 'should have scanned at least one file');
  });
});
