import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { checkGuardSource } from '../../tools/lib/source-guard.ts';
import { PR_WRITE_PATH_GUARD } from './pr-write-path-guard.ts';

const patternsOf = (file: string, source: string) =>
  checkGuardSource(PR_WRITE_PATH_GUARD, file, source).map((finding) => finding.pattern);

describe('pr-write-path guard — forbidden shapes', () => {
  it('flags gh pr edit in TypeScript', () => {
    assert.deepEqual(patternsOf('a.ts', 'run(`gh pr edit 7 --title "New"`);'), ['gh-pr-edit']);
    assert.deepEqual(patternsOf('a.ts', 'execSync("gh pr edit $pr --body $body");'), ['gh-pr-edit']);
  });

  it('flags gh pr edit in shell scripts', () => {
    assert.deepEqual(patternsOf('a.sh', 'gh pr edit "$pr_number" --title "New"'), ['gh-pr-edit']);
    assert.deepEqual(patternsOf('a.sh', 'gh pr edit "$pr" --body "$new_body"'), ['gh-pr-edit']);
  });

  it('flags gh pr edit with and without arguments', () => {
    assert.deepEqual(patternsOf('a.ts', 'cmd(`gh pr edit 42 ...args`);'), ['gh-pr-edit']);
  });
});

describe('pr-write-path guard — clean shapes', () => {
  it('ignores REST API writes via gh api PATCH', () => {
    const source = [
      "gh api --method PATCH repos/{repo}/pulls/{n} --input -",
      "updatePullRequest(pr, { title: 'New' })",
      "wavemill_run_tool \"update-pr.ts\" 42 --title \"New\"",
      '',
    ].join('\n');
    assert.deepEqual(patternsOf('a.ts', source), []);
  });

  it('ignores prose documentation about the avoided command', () => {
    const source = 'The old path used `gh pr edit --add-label` which is now deprecated.';
    assert.deepEqual(patternsOf('a.md', source), []);
  });

  it('ignores comments that name the avoided command', () => {
    const source = [
      '// allow-pr-write-path: help text naming the avoided command',
      "    '    GraphQL path behind `gh pr edit --add-label`.',",
      '// Use the REST API instead of gh pr edit',
      '',
    ].join('\n');
    assert.deepEqual(patternsOf('a.ts', source), []);
  });

  it('honours the allow-pr-write-path suppression', () => {
    assert.deepEqual(patternsOf('a.ts', '// allow-pr-write-path: fixture\ngh pr edit 1;\n'), []);
  });

  it('names the invariant source as github.ts, guard, and tools', () => {
    const paths = PR_WRITE_PATH_GUARD.invariantPaths;
    assert.ok(paths.includes('shared/lib/github.ts'), 'github.ts');
    assert.ok(paths.includes('tools/update-pr.ts'), 'update-pr.ts');
    assert.ok(paths.includes('tools/add-pr-label.ts'), 'add-pr-label.ts');
  });
});
