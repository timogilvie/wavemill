/**
 * Tests for task-work path filtering (HOK-3808): verifying that both touch-set
 * builders drop mill-owned untracked and gitignored untracked paths consistently.
 */

import { strict as assert } from 'node:assert';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { execSync } from 'node:child_process';
import { gatherTaskWorkFacts, filterTaskWorkPaths } from './mill-owned-paths.ts';
import { extractPredictedFiles } from './task-packet-utils.ts';
import { predictTouchSetDeterministic, createGitRepoProbe } from './touch-set-predictor.ts';
import { computeBranchOwnTouchSet, expandDeclaredPaths } from './in-flight-touch-sets.ts';

test('gatherTaskWorkFacts: zero paths → empty map', () => {
  const facts = gatherTaskWorkFacts('/tmp', []);
  assert.deepEqual(facts, new Map());
});

test('gatherTaskWorkFacts: tracked paths are marked tracked', () => {
  const tmpDir = mkdtempSync(join('/tmp', 'touch-set-test-'));
  try {
    execSync('git init', { cwd: tmpDir });
    execSync('git config user.email "test@example.com"', { cwd: tmpDir });
    execSync('git config user.name "Test"', { cwd: tmpDir });
    writeFileSync(join(tmpDir, 'tracked.ts'), 'export const x = 1;');
    execSync('git add tracked.ts', { cwd: tmpDir });
    execSync('git commit -m "initial"', { cwd: tmpDir });

    const facts = gatherTaskWorkFacts(tmpDir, ['tracked.ts']);
    assert.equal(facts.get('tracked.ts')?.tracked, true);
  } finally {
    rmSync(tmpDir, { recursive: true });
  }
});

test('gatherTaskWorkFacts: untracked but not gitignored files are marked untracked but not gitignored', () => {
  const tmpDir = mkdtempSync(join('/tmp', 'touch-set-test-'));
  try {
    execSync('git init', { cwd: tmpDir });
    execSync('git config user.email "test@example.com"', { cwd: tmpDir });
    execSync('git config user.name "Test"', { cwd: tmpDir });
    writeFileSync(join(tmpDir, 'new.ts'), 'export const x = 1;');

    const facts = gatherTaskWorkFacts(tmpDir, ['new.ts']);
    assert.equal(facts.get('new.ts')?.tracked, false);
    assert.equal(facts.get('new.ts')?.gitignored, false);
  } finally {
    rmSync(tmpDir, { recursive: true });
  }
});

test('gatherTaskWorkFacts: gitignored untracked files are marked gitignored', () => {
  const tmpDir = mkdtempSync(join('/tmp', 'touch-set-test-'));
  try {
    execSync('git init', { cwd: tmpDir });
    execSync('git config user.email "test@example.com"', { cwd: tmpDir });
    execSync('git config user.name "Test"', { cwd: tmpDir });
    writeFileSync(join(tmpDir, '.gitignore'), 'node_modules/**\n*.ignore\n');
    writeFileSync(join(tmpDir, 'test.ignore'), 'ignore me');

    const facts = gatherTaskWorkFacts(tmpDir, ['test.ignore']);
    assert.equal(facts.get('test.ignore')?.tracked, false);
    assert.equal(facts.get('test.ignore')?.gitignored, true);
  } finally {
    rmSync(tmpDir, { recursive: true });
  }
});

test('filterTaskWorkPaths: keeps tracked paths', () => {
  const paths = ['a.ts', 'b.ts'];
  const facts = new Map([
    ['a.ts', { tracked: true, gitignored: false }],
    ['b.ts', { tracked: true, gitignored: true }],
  ]);
  const result = filterTaskWorkPaths(paths, facts);
  assert.deepEqual(result, ['a.ts', 'b.ts']);
});

test('filterTaskWorkPaths: drops untracked gitignored paths', () => {
  const paths = ['a.ts', 'b.ts', 'c.ts'];
  const facts = new Map([
    ['a.ts', { tracked: false, gitignored: false }],
    ['b.ts', { tracked: false, gitignored: true }],
    ['c.ts', { tracked: false, gitignored: false }],
  ]);
  const result = filterTaskWorkPaths(paths, facts);
  assert.deepEqual(result, ['a.ts', 'c.ts']);
});

test('REQ-F3: predictTouchSetDeterministic (candidate side) and expandDeclaredPaths (in-flight declared half) agree on identical declared entries in one repo', () => {
  const tmpDir = mkdtempSync(join('/tmp', 'touch-set-parity-'));
  try {
    execSync('git init', { cwd: tmpDir });
    execSync('git config user.email "test@example.com"', { cwd: tmpDir });
    execSync('git config user.name "Test"', { cwd: tmpDir });

    // Tracked.
    writeFileSync(join(tmpDir, 'a.ts'), 'export const a = 1;\n');
    mkdirSync(join(tmpDir, 'sub'), { recursive: true });
    writeFileSync(join(tmpDir, 'sub', 'b.ts'), 'export const b = 1;\n');
    execSync('git add a.ts sub/b.ts', { cwd: tmpDir });
    execSync('git commit -m "initial"', { cwd: tmpDir });

    // Untracked, not mill-owned, not gitignored: real new task work.
    writeFileSync(join(tmpDir, 'new-untracked.ts'), 'export const c = 1;\n');

    // Untracked, mill-owned: exists on disk but must be dropped by both sides.
    mkdirSync(join(tmpDir, '.wavemill', 'context'), { recursive: true });
    writeFileSync(join(tmpDir, '.wavemill', 'context', 'invariant-index.md'), '# generated\n');

    // `not-exist.ts` is declared but never created: dropped by the existence
    // gate on both sides (REQ-F3's stray-token agreement).
    const markdown = [
      '## Key Files',
      '- `a.ts`',
      '- `sub/b.ts`',
      '- `new-untracked.ts`',
      '- `.wavemill/context/invariant-index.md`',
      '- `not-exist.ts`',
    ].join('\n');
    const declaredTokens = extractPredictedFiles(markdown);

    const probe = createGitRepoProbe(tmpDir);
    const candidateResult = predictTouchSetDeterministic({ id: 'HOK-PARITY', description: markdown }, probe);
    const candidateFiles = candidateResult.entries.map((e) => e.path).sort();

    const inFlightFiles = expandDeclaredPaths(tmpDir, declaredTokens).sort();

    const expected = ['a.ts', 'new-untracked.ts', 'sub/b.ts'];
    assert.deepEqual(candidateFiles, expected, 'candidate side (predictTouchSetDeterministic)');
    assert.deepEqual(inFlightFiles, expected, 'in-flight side (expandDeclaredPaths)');
    assert.deepEqual(candidateFiles, inFlightFiles, 'both builders must agree given identical inputs');
  } finally {
    rmSync(tmpDir, { recursive: true });
  }
});

// protects: a real worktree's node_modules (over 1 MiB of untracked paths)
// overflowing git's output buffer, which made every in-flight set unknown.
test('computeBranchOwnTouchSet: ignored paths larger than the default output buffer are dropped, new work is kept', () => {
  const tmpDir = mkdtempSync(join('/tmp', 'touch-set-test-'));
  try {
    const git = (args: string) => execSync(`git ${args}`, { cwd: tmpDir, stdio: 'ignore' });
    git('init');
    git('config user.email "test@example.com"');
    git('config user.name "Test"');
    writeFileSync(join(tmpDir, '.gitignore'), 'node_modules/\n');
    git('add .gitignore');
    git('commit -m "initial"');
    mkdirSync(join(tmpDir, 'node_modules'));
    for (let i = 0; i < 6000; i += 1) writeFileSync(join(tmpDir, 'node_modules', `${i}-${'x'.repeat(200)}`), '');
    writeFileSync(join(tmpDir, 'new.ts'), 'export {};');

    assert.deepEqual(computeBranchOwnTouchSet({ worktree: tmpDir, baseRef: 'HEAD', baseSha: 'HEAD' }).files, ['new.ts']);
  } finally {
    rmSync(tmpDir, { recursive: true });
  }
});

// protects: passing every path on git's command line, which fails past ARG_MAX.
test('gatherTaskWorkFacts: more path bytes than the OS argument limit still gives exact facts', () => {
  const tmpDir = mkdtempSync(join('/tmp', 'touch-set-test-'));
  try {
    execSync('git init', { cwd: tmpDir, stdio: 'ignore' });
    writeFileSync(join(tmpDir, '.gitignore'), 'node_modules/\n');
    const ignored = Array.from({ length: 20000 }, (_, i) => `node_modules/${i}-${'x'.repeat(200)}`);

    const facts = gatherTaskWorkFacts(tmpDir, [...ignored, 'new.ts']);
    assert.deepEqual(filterTaskWorkPaths([...ignored, 'new.ts'], facts), ['new.ts']);
  } finally {
    rmSync(tmpDir, { recursive: true });
  }
});
