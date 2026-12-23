/**
 * Core selection logic for `tests/run-related.sh`: given a changed-file set,
 * return the plan of tests to run (grouped by runner) plus the reason tags
 * the shell layer prints for `--dry-run` output.
 *
 * Kept pure (no process spawn, no shell) so the shell harness has a stable
 * JSON contract and the logic is unit-testable from TS.
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';

import { loadOrBuildGraph, transitiveDependents } from './build-ts-graph.ts';
import { discoverTestSuites } from '../../shared/lib/test-discovery.ts';

export type FileKind = 'ts' | 'shell' | 'test' | 'prompt' | 'other';

export interface ChangedFile {
  path: string;
  kind: FileKind;
}

export type RunnerKind = 'node-test' | 'tsx-single' | 'bash-test' | 'preflight' | 'journeys';

export interface SelectedTest {
  path: string;
  runner: RunnerKind;
  /** Short reason tag (e.g. "ts-dep", "shell-dep", "preflight", "mill-core"). */
  reason: string;
}

export interface SelectionPlan {
  changed: ChangedFile[];
  /** The local plan, already bounded by the time budget. */
  tests: SelectedTest[];
  /** True when a mill-core path triggered the journeys suite. */
  journeysInjected: boolean;
  /** Related rows that did not fit `maxLocalCiSeconds`; PR CI runs them. */
  deferred: SelectedTest[];
  deferredToCI: number;
  /** Budget and the estimated CI seconds the budgeted local rows cost. */
  budget: { maxLocalCiSeconds: number; usedSeconds: number };
  /** The line the runner prints when rows were deferred; null otherwise. */
  deferralNotice: string | null;
}

/** `tests/ci-test-weights.json` (HOK-2939): per-suite median ms by test key. */
export interface TestWeights {
  defaultMs: number;
  suites: Readonly<Record<string, Readonly<Record<string, number>>>>;
}

export interface SelectOptions {
  repoRoot: string;
  /** Repo-relative paths. Pre-normalized by the caller. */
  changedPaths: readonly string[];
  /** When true, suppress the journey-suite injection. */
  noJourneys?: boolean;
  /**
   * When true, a mill-core change selects every golden journey (the previous
   * behaviour) instead of the smoke journey plus changed journey files.
   */
  allJourneys?: boolean;
  /** CI seconds the budgeted rows may cost locally (`getRelatedTestsConfig`). */
  maxLocalCiSeconds?: number;
  /** Row costs; defaults to the repo's `tests/ci-test-weights.json`. */
  testWeights?: TestWeights;
  /**
   * `git diff -U0` of the change set. Shell function hits come from the
   * functions it touches; a changed shell file absent from it falls back to
   * every function the file defines.
   */
  shellDiff?: string;
}

export const DEFAULT_MAX_LOCAL_CI_SECONDS = 120;
const WEIGHTS_FILE = 'tests/ci-test-weights.json';
const FALLBACK_WEIGHT_MS = 30_000;

const MILL_CORE_FILES = new Set([
  'shared/lib/wavemill-monitor.sh',
  'shared/lib/wavemill-startup-runner.sh',
  'shared/lib/wavemill-common.sh',
  'shared/lib/tend-controller.ts',
  'shared/lib/tend-loop.ts',
  'shared/lib/ready-stage.ts',
  'shared/lib/ready-tend-handoff.ts',
  'shared/lib/promotion-controller.ts',
  'shared/lib/workflow-state.ts',
  'shared/lib/merge-labels.ts',
  'shared/lib/agent-adapters.sh',
  'shared/lib/native-agent/launch-coding.ts',
  'shared/lib/native-agent/launch-planning.ts',
  'shared/lib/native-agent/review.ts',
]);

const MILL_CORE_PREFIXES = ['tests/journeys/', 'tests/fakes/'];

/**
 * The journey every mill-core change runs locally. The full journey suite runs
 * in CI via weighted shards (HOK-3689, Golden Journeys check); running all
 * ~100 journeys serially locally took ~1h on a laptop per verification call.
 */
export const SMOKE_JOURNEY = 'happy-path';

const JOURNEYS_DIR = 'tests/journeys';
const JOURNEY_FILE_RE = /^tests\/journeys\/([^/]+)\.journey\.sh$/;

function journeyPath(name: string): string {
  return `${JOURNEYS_DIR}/${name}.journey.sh`;
}

function listJourneyNames(repoRoot: string): string[] {
  try {
    // Use test discovery so opted-out journeys (# wavemill-test-suite: none)
    // are excluded from local runs just as they are from CI shards (HOK-3689).
    const suites = discoverTestSuites(repoRoot);
    return suites.journeys
      .map((id) => id.replace(/^journeys\//, '').replace(/\.journey\.sh$/, ''))
      .sort();
  } catch {
    return [];
  }
}

/**
 * Journeys to run locally for a mill-core change: each changed journey file
 * that still exists, plus {@link SMOKE_JOURNEY}; or every journey when
 * `all` is set. Names that have no journey file on disk are never returned,
 * so `run-journeys.sh` is never handed an unknown name.
 */
export function selectJourneys(
  repoRoot: string,
  changedPaths: readonly string[],
  all: boolean,
): SelectedTest[] {
  const known = new Set(listJourneyNames(repoRoot));
  const picked = new Map<string, string>();
  if (all) {
    for (const name of known) picked.set(name, 'mill-core-all');
  } else {
    for (const p of changedPaths) {
      const name = JOURNEY_FILE_RE.exec(p)?.[1];
      if (name && known.has(name)) picked.set(name, 'changed-journey');
    }
    if (known.has(SMOKE_JOURNEY) && !picked.has(SMOKE_JOURNEY)) {
      picked.set(SMOKE_JOURNEY, 'mill-core-smoke');
    }
  }
  return Array.from(picked.entries()).map(([name, reason]) => ({
    path: journeyPath(name),
    runner: 'journeys' as const,
    reason,
  }));
}

const GENERIC_FN_NAMES = new Set([
  'log', 'warn', 'info', 'error', 'debug', 'fatal',
  'pass', 'fail', 'skip', 'done', 'die', 'retry',
  'main', 'init', 'setup', 'cleanup', 'teardown',
  'gh', 'jq', 'node', 'npm', 'npx', 'rg', 'cat', 'echo',
  'ls', 'rm', 'mv', 'cp', 'cd',
]);

export function classifyPath(p: string): FileKind {
  if (/\.(test)\.(ts|tsx|js|mjs|cjs|sh)$/.test(p)) return 'test';
  if (p.startsWith('tools/prompts/') || p.startsWith('commands/')) return 'prompt';
  if (/\.sh$/.test(p)) return 'shell';
  if (/\.(ts|tsx|js|mjs|cjs)$/.test(p)) return 'ts';
  return 'other';
}

export function isMillCorePath(p: string): boolean {
  if (MILL_CORE_FILES.has(p)) return true;
  return MILL_CORE_PREFIXES.some((prefix) => p.startsWith(prefix));
}

function isTestFile(p: string): boolean {
  return /\.(test)\.(ts|tsx|js|mjs|cjs|sh)$/.test(p);
}

function isShellTest(p: string): boolean {
  return /\.test\.sh$/.test(p);
}

interface RegisteredTests {
  unit: Set<string>;
  customTs: Set<string>;
  customSh: Set<string>;
  shell: Set<string>;
}

function loadRegisteredTests(repoRoot: string): RegisteredTests {
  // Suite membership comes from test discovery (HOK-3466), never a list.
  const suites = discoverTestSuites(repoRoot);
  return {
    unit: new Set(suites.unit),
    customTs: new Set(suites.custom.filter((file) => !file.endsWith('.sh'))),
    customSh: new Set(suites.custom.filter((file) => file.endsWith('.sh'))),
    shell: new Set(suites.shell.map((name) => `tests/${name}`)),
  };
}

function runnerFor(testPath: string, reg: RegisteredTests): RunnerKind | null {
  if (reg.unit.has(testPath)) return 'node-test';
  if (reg.customTs.has(testPath)) return 'tsx-single';
  if (reg.customSh.has(testPath)) return 'bash-test';
  if (reg.shell.has(testPath)) return 'bash-test';
  return null;
}

function triggersPreflight(p: string): boolean {
  if (/^tools\/check-[^/]+\.ts$/.test(p)) return true;
  if (/^tests\/check-[^/]+\.test\.(sh|ts)$/.test(p)) return true;
  if (/^shared\/lib\/[^/]+\.sh$/.test(p)) return true;
  // Build/graph inputs: a change to tsconfig* or package.json can remap path
  // aliases or deps and silently break the regex-only TS import graph. Run
  // the preflight guards as a safe superset.
  if (/^tsconfig[^/]*\.json$/.test(p)) return true;
  if (p === 'package.json') return true;
  return false;
}

const FN_DEF_RE = /^(?:function\s+)?([a-zA-Z_][a-zA-Z0-9_-]*)\s*\(\)/;

/**
 * Project-specific function names only. Generic command-wrapper names and
 * short names without an underscore (`log`, `jq`, `gh`) would drag in every
 * test that incidentally uses the command.
 */
function isScannableFnName(name: string): boolean {
  if (GENERIC_FN_NAMES.has(name)) return false;
  return name.length >= 6 || name.includes('_');
}

function definedFunctions(source: string): { name: string; start: number; end: number }[] {
  const lines = source.split('\n');
  const defs: { name: string; start: number; end: number }[] = [];
  lines.forEach((line, index) => {
    const name = FN_DEF_RE.exec(line)?.[1];
    if (!name) return;
    let end = index;
    if (!/\}\s*(?:#.*)?$/.test(line)) {
      while (end + 1 < lines.length && !/^\}/.test(lines[end] ?? '') && !FN_DEF_RE.test(lines[end + 1] ?? '')) {
        end += 1;
      }
    }
    defs.push({ name, start: index + 1, end: end + 1 });
  });
  return defs;
}

function isShellSource(p: string): boolean {
  return /\.sh$/.test(p) && !/\.test\.sh$/.test(p);
}

/**
 * Functions a `git diff -U0` changes, by repo-relative shell path: every
 * function whose definition line is added or removed, plus every function
 * whose body (in the working-tree file) overlaps a changed hunk.
 */
export function touchedShellFunctions(repoRoot: string, diffText: string): Map<string, Set<string>> {
  const files = new Map<string, { lines: number[]; names: Set<string> }>();
  let current: { lines: number[]; names: Set<string> } | null = null;
  let inHeader = false;
  let oldPath = '';
  for (const line of diffText.split('\n')) {
    if (line.startsWith('diff --git ')) {
      inHeader = true;
      current = null;
    } else if (inHeader && line.startsWith('--- ')) {
      oldPath = line.slice(4).replace(/^a\//, '');
    } else if (inHeader && line.startsWith('+++ ')) {
      inHeader = false;
      const newPath = line.slice(4).replace(/^b\//, '');
      const file = newPath === '/dev/null' ? oldPath : newPath;
      current = null;
      if (isShellSource(file)) {
        current = files.get(file) ?? { lines: [], names: new Set<string>() };
        files.set(file, current);
      }
    } else if (current) {
      const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
      if (hunk) {
        const start = Number(hunk[1]);
        const count = hunk[2] === undefined ? 1 : Number(hunk[2]);
        for (let i = 0; i < Math.max(count, 1); i += 1) current.lines.push(start + i);
      } else if (/^[+-]/.test(line)) {
        const name = FN_DEF_RE.exec(line.slice(1))?.[1];
        if (name) current.names.add(name);
      }
    }
  }
  const result = new Map<string, Set<string>>();
  for (const [file, { lines, names }] of files) {
    let source = '';
    try {
      source = readFileSync(path.join(repoRoot, file), 'utf8');
    } catch { /* deleted: only the removed definitions count */ }
    for (const fn of definedFunctions(source)) {
      if (lines.some((n) => n >= fn.start && n <= fn.end)) names.add(fn.name);
    }
    result.set(file, new Set([...names].filter(isScannableFnName)));
  }
  return result;
}

/**
 * Shell dep scan: for each changed `.sh`, find tests that call a function
 * the change touches (`touched`, from the diff; every function the file
 * defines when the diff does not cover it) and tests that reference its
 * basename (coarse but inclusive). A function hit is the stronger relation
 * and wins the reason tag.
 */
export function scanShellReferences(
  repoRoot: string,
  changedShell: readonly string[],
  touched: ReadonlyMap<string, ReadonlySet<string>> = new Map(),
): { testPath: string; reason: string }[] {
  const results = new Map<string, string>();
  const testFiles: string[] = [];
  const testsDir = path.join(repoRoot, 'tests');
  try {
    // Shallow scan — the suite layout keeps shell tests at tests/*.test.sh
    const entries = readdirSync(testsDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      if (!entry.name.endsWith('.test.sh')) continue;
      testFiles.push(path.join('tests', entry.name));
    }
  } catch {
    return [];
  }
  if (testFiles.length === 0) return [];

  // Pre-read test sources once
  const sources = new Map<string, string>();
  for (const tf of testFiles) {
    try {
      sources.set(tf, readFileSync(path.join(repoRoot, tf), 'utf8'));
    } catch { /* skip */ }
  }

  for (const changed of changedShell) {
    let fnNames = touched.get(changed);
    if (!fnNames) {
      let changedSource = '';
      try {
        changedSource = readFileSync(path.join(repoRoot, changed), 'utf8');
      } catch { /* skip */ }
      fnNames = new Set(definedFunctions(changedSource).map((fn) => fn.name).filter(isScannableFnName));
    }
    for (const fn of fnNames) {
      // Match whole-word occurrences only (coarse but good enough)
      const wordRe = new RegExp(`\\b${escapeRe(fn)}\\b`);
      for (const [tf, source] of sources) {
        if (results.has(tf)) continue;
        if (wordRe.test(source)) results.set(tf, `shell-fn:${fn}`);
      }
    }
  }
  for (const changed of changedShell) {
    const basename = path.basename(changed);
    for (const [tf, source] of sources) {
      if (results.has(tf)) continue;
      if (source.includes(basename)) results.set(tf, `shell-dep:${basename}`);
    }
  }

  return Array.from(results.entries())
    .map(([testPath, reason]) => ({ testPath, reason }))
    .sort((a, b) => a.testPath.localeCompare(b.testPath));
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function selectRelatedTests(options: SelectOptions): SelectionPlan {
  const { repoRoot, changedPaths } = options;
  const changedExistingPaths = changedPaths.filter((p) => existsSync(path.join(repoRoot, p)));
  const changed: ChangedFile[] = changedPaths.map((p) => ({ path: p, kind: classifyPath(p) }));
  const reg = loadRegisteredTests(repoRoot);

  const selected = new Map<string, SelectedTest>();

  // 1. Changed test files are themselves selected (if registered).
  for (const file of changed) {
    if (file.kind !== 'test') continue;
    const runner = runnerFor(file.path, reg);
    if (runner) {
      selected.set(file.path, { path: file.path, runner, reason: 'changed-test' });
    }
  }

  // 2. TS transitive dependents.
  const changedTsPaths = changed
    .filter((f) => f.kind === 'ts' || (f.kind === 'test' && /\.(ts|tsx|js|mjs|cjs)$/.test(f.path)))
    .map((f) => f.path);

  if (changedTsPaths.length > 0) {
    const graph = loadOrBuildGraph(repoRoot);
    const transitive = transitiveDependents(graph, changedTsPaths);
    for (const dep of transitive) {
      if (!isTestFile(dep)) continue;
      if (isShellTest(dep)) continue;
      if (selected.has(dep)) continue;
      const runner = runnerFor(dep, reg);
      if (runner) {
        selected.set(dep, { path: dep, runner, reason: 'ts-dep' });
      }
    }
  }

  // 3. Shell references.
  const changedShellPaths = changedExistingPaths.filter((p) => /\.sh$/.test(p) && !/\.test\.sh$/.test(p));
  if (changedShellPaths.length > 0) {
    const touched = options.shellDiff ? touchedShellFunctions(repoRoot, options.shellDiff) : undefined;
    for (const hit of scanShellReferences(repoRoot, changedShellPaths, touched)) {
      if (!isShellTest(hit.testPath)) continue;
      if (selected.has(hit.testPath)) continue;
      const runner = runnerFor(hit.testPath, reg);
      if (runner === 'bash-test') {
        selected.set(hit.testPath, { path: hit.testPath, runner, reason: hit.reason });
      }
    }
  }

  // 4. Preflight injection.
  if (changed.some((f) => triggersPreflight(f.path))) {
    selected.set('__preflight__', { path: '__preflight__', runner: 'preflight', reason: 'preflight' });
  }

  // 5. Mill-core journey injection: the smoke journey plus changed journeys
  //    (or all of them with allJourneys). CI runs the full matrix.
  let journeysInjected = false;
  if (!options.noJourneys && changed.some((f) => isMillCorePath(f.path))) {
    for (const journey of selectJourneys(repoRoot, changedPaths, options.allJourneys === true)) {
      selected.set(journey.path, journey);
      journeysInjected = true;
    }
  }

  const maxLocalCiSeconds = options.maxLocalCiSeconds ?? DEFAULT_MAX_LOCAL_CI_SECONDS;
  const bounded = applyLocalBudget(
    Array.from(selected.values()),
    maxLocalCiSeconds,
    options.testWeights ?? loadTestWeights(repoRoot),
  );
  const usedSeconds = Math.round(bounded.usedMs / 1000);
  return {
    changed,
    tests: bounded.local,
    journeysInjected,
    deferred: bounded.deferred,
    deferredToCI: bounded.deferred.length,
    budget: { maxLocalCiSeconds, usedSeconds },
    deferralNotice: bounded.deferred.length === 0
      ? null
      : `[run-related] local budget ${maxLocalCiSeconds}s: running ${bounded.local.length} entries `
        + `(~${usedSeconds}s budgeted), deferred ${bounded.deferred.length} entries to PR CI, which runs the complete suite`,
  };
}

/**
 * Relation strength, strongest first. Rank 0 rows (changed tests, changed
 * journeys, preflight, the smoke journey) always run and cost no budget.
 */
const PINNED_REASONS = new Set(['changed-test', 'changed-journey', 'preflight', 'mill-core-smoke', 'mill-core-all']);

function relationRank(reason: string): number {
  if (PINNED_REASONS.has(reason)) return 0;
  if (reason.startsWith('shell-fn:')) return 1;
  if (reason === 'ts-dep') return 2;
  return 3;
}

export function loadTestWeights(repoRoot: string): TestWeights {
  try {
    const parsed = JSON.parse(readFileSync(path.join(repoRoot, WEIGHTS_FILE), 'utf8')) as Partial<TestWeights>;
    return { defaultMs: parsed.defaultMs ?? FALLBACK_WEIGHT_MS, suites: parsed.suites ?? {} };
  } catch {
    return { defaultMs: FALLBACK_WEIGHT_MS, suites: {} };
  }
}

/** A test's CI median: unit/custom keys are repo-relative, shell keys relative to tests/. */
export function testCostMs(testPath: string, weights: TestWeights): number {
  const shellKey = testPath.replace(/^tests\//, '');
  return weights.suites.unit?.[testPath]
    ?? weights.suites.custom?.[testPath]
    ?? weights.suites.shell?.[shellKey]
    ?? weights.defaultMs;
}

/**
 * The one local budget (HOK-3687): pinned rows always run; every other row,
 * whatever its relation kind, is admitted strongest relation first and, within
 * a relation, cheapest first, while its CI time fits `maxLocalCiSeconds`. The
 * rest are deferred to PR CI.
 */
export function applyLocalBudget(
  rows: readonly SelectedTest[],
  maxLocalCiSeconds: number,
  weights: TestWeights,
): { local: SelectedTest[]; deferred: SelectedTest[]; usedMs: number } {
  const budgetMs = maxLocalCiSeconds * 1000;
  const ranked = rows
    .map((row) => {
      const rank = relationRank(row.reason);
      return { row, rank, cost: rank === 0 ? 0 : testCostMs(row.path, weights) };
    })
    .sort((a, b) => a.rank - b.rank || a.cost - b.cost || a.row.path.localeCompare(b.row.path));
  const local: SelectedTest[] = [];
  const deferred: SelectedTest[] = [];
  let usedMs = 0;
  for (const { row, cost } of ranked) {
    if (usedMs + cost <= budgetMs) {
      local.push(row);
      usedMs += cost;
    } else {
      deferred.push(row);
    }
  }
  const byPath = (a: SelectedTest, b: SelectedTest) => a.path.localeCompare(b.path);
  return { local: local.sort(byPath), deferred: deferred.sort(byPath), usedMs };
}
