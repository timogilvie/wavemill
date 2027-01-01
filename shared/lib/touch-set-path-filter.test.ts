/**
 * Tests for task-work path filtering (HOK-3808): verifying that both touch-set
 * builders drop mill-owned untracked and gitignored untracked paths consistently.
 */

import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { execSync } from 'node:child_process';
import { gatherTaskWorkFacts, filterTaskWorkPaths } from './mill-owned-paths.ts';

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
