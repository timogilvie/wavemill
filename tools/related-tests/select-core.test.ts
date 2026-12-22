/**
 * Protects: the one related-test budget (HOK-3687). The selector bounds every
 * relation kind by CI time, never defers the pinned rows, and takes shell
 * function hits from the functions a diff touches.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  applyLocalBudget,
  loadTestWeights,
  selectRelatedTests,
  testCostMs,
  touchedShellFunctions,
  type SelectedTest,
} from './select-core.ts';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

const row = (path: string, reason: string): SelectedTest => ({ path, runner: 'bash-test', reason });

describe('applyLocalBudget', () => {
  const weights = {
    defaultMs: 30_000,
    suites: { shell: { 'a.test.sh': 50_000, 'b.test.sh': 10_000, 'c.test.sh': 70_000, 'pinned.test.sh': 900_000 } },
  };

  it('admits the strongest relation first, cheapest first, and defers the rest', () => {
    const result = applyLocalBudget([
      row('tests/a.test.sh', 'shell-dep:lib.sh'),
      row('tests/b.test.sh', 'shell-dep:lib.sh'),
      row('tests/c.test.sh', 'shell-fn:lib_fn'),
      row('tests/pinned.test.sh', 'changed-test'),
      row('__preflight__', 'preflight'),
    ], 120, weights);
    // pinned + preflight free; shell-fn c (70 s) first, then b (10 s); a (50 s) would exceed 120 s.
    assert.deepEqual(result.local.map((t) => t.path), ['__preflight__', 'tests/b.test.sh', 'tests/c.test.sh', 'tests/pinned.test.sh']);
    assert.deepEqual(result.deferred.map((t) => t.path), ['tests/a.test.sh']);
    assert.equal(result.usedMs, 80_000);
  });

  it('costs unit tests by repo path and shell tests by their tests/ key', () => {
    const w = { defaultMs: 7, suites: { unit: { 'shared/lib/x.test.ts': 3 }, shell: { 'y.test.sh': 5 } } };
    assert.equal(testCostMs('shared/lib/x.test.ts', w), 3);
    assert.equal(testCostMs('tests/y.test.sh', w), 5);
    assert.equal(testCostMs('tests/unknown.test.sh', w), 7);
  });
});

describe('touchedShellFunctions', () => {
  it('names the function whose body a hunk changes, and added or removed definitions', () => {
    const dir = mkdtempSync(join(tmpdir(), 'select-core-'));
    try {
      writeFileSync(join(dir, 'lib.sh'), [
        '#!/usr/bin/env bash',
        'lib_alpha() {',
        '  echo alpha changed',
        '}',
        'lib_beta() { echo beta; }',
        'lib_gamma() {',
        '  echo gamma',
        '}',
        '',
      ].join('\n'));
      const diff = [
        'diff --git a/lib.sh b/lib.sh',
        '--- a/lib.sh',
        '+++ b/lib.sh',
        '@@ -3 +3 @@ lib_alpha() {',
        '-  echo alpha',
        '+  echo alpha changed',
        '@@ -9,3 +8,0 @@ lib_gamma() {',
        '-lib_removed() {',
        '-  echo gone',
        '-}',
        'diff --git a/x.ts b/x.ts',
        '--- a/x.ts',
        '+++ b/x.ts',
        '@@ -1 +1 @@',
        '-const ts_fn = () => 1;',
        '+const ts_fn = () => 2;',
        '',
      ].join('\n');
      const touched = touchedShellFunctions(dir, diff);
      assert.deepEqual([...touched.keys()], ['lib.sh']);
      assert.deepEqual([...touched.get('lib.sh')!].sort(), ['lib_alpha', 'lib_gamma', 'lib_removed']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('HOK-3660 replay', () => {
  // Incident evidence (HOK-3231): the HOK-3660 change set, its shell diff and
  // the pre-fix selection histogram. On the base selector the plan defers
  // nothing and keeps the shell-fn:log_warn rows, so these assertions fail.
  const fixturePath = join(repoRoot, 'tests', 'fixtures', 'incident-replay', 'real', 'hok3687-related-test-oversized-selection', 'incident.json');
  const fixture = JSON.parse(readFileSync(fixturePath, 'utf8')) as {
    input: { changedPaths: string[]; shellDiff: string };
    preFix: { total: number; localCount: number };
    fix: { expectedLocalBudgetMs: number; forbiddenReasons: string[] };
  };
  const { changedPaths, shellDiff } = fixture.input;
  const budgetSeconds = fixture.fix.expectedLocalBudgetMs / 1000;

  it('bounds the budgeted rows by maxLocalCiSeconds and keeps every pinned row', () => {
    const plan = selectRelatedTests({ repoRoot, changedPaths, shellDiff, maxLocalCiSeconds: budgetSeconds });
    const weights = loadTestWeights(repoRoot);
    const pinned = new Set(['changed-test', 'changed-journey', 'preflight', 'mill-core-smoke']);
    const budgetedMs = plan.tests
      .filter((t) => !pinned.has(t.reason))
      .reduce((sum, t) => sum + testCostMs(t.path, weights), 0);
    assert.ok(budgetedMs <= fixture.fix.expectedLocalBudgetMs, `budgeted rows cost ${budgetedMs} ms > ${fixture.fix.expectedLocalBudgetMs} ms`);
    const local = new Set(plan.tests.map((t) => t.path));
    for (const path of [
      'shared/lib/in-flight-touch-sets.test.ts',
      'tests/async-in-flight-touch-set.test.sh',
      'tests/journeys/in-flight-declared-scope-hold.journey.sh',
      'tests/journeys/happy-path.journey.sh',
      '__preflight__',
    ]) {
      assert.ok(local.has(path), `${path} must run locally`);
    }
    assert.ok(plan.tests.length < fixture.preFix.localCount, `plan keeps ${plan.tests.length} of the pre-fix ${fixture.preFix.localCount} local rows`);
    assert.ok(plan.deferredToCI > 0, 'expected rows deferred to PR CI');
    assert.equal(plan.deferredToCI, plan.deferred.length);
    assert.match(plan.deferralNotice ?? '', /deferred \d+ entries to PR CI/);
  });

  it('takes shell-fn hits from the diff, not every function the file defines', () => {
    const plan = selectRelatedTests({ repoRoot, changedPaths, shellDiff, maxLocalCiSeconds: budgetSeconds });
    const reasons = new Set([...plan.tests, ...plan.deferred].map((t) => t.reason));
    for (const reason of fixture.fix.forbiddenReasons) {
      assert.ok(!reasons.has(reason), `${reason} selected although the diff does not touch it`);
    }
  });
});
