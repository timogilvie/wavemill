/**
 * In-flight touch-set overlap engine (HOK-3306, picker 3/9).
 *
 * The queue planner sees only the backlog. In-flight tasks (coding, review,
 * ready, merge-queued, or still-planning) do not appear in the planner's
 * input, so a backlog candidate whose predicted touch set overlaps a running
 * task's touch set would otherwise be offered for launch and collide at
 * tend time. The monitor passes each in-flight task's touch set to the picker
 * through `plan-queue.ts --in-flight-file`; this module synthesizes
 * `sharedSurfaceConflicts` edges from the overlap so the existing
 * `selectLaunchSet` adjacency path holds the candidate with
 * `conflicts_with_in_flight`.
 *
 * Append-only registries and lock files are filtered on both sides to avoid
 * false positives (every merge touches `.wavemill/registry/*`).
 */

import { existsSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute, join, posix } from 'node:path';
import { compareTaskIds, type ConflictEdge, type QueuePlan } from './plan-queue-utils.ts';
import { getBranchOwnChanges, type BranchDiffEvidence } from './git-branch-changes.ts';
import { resolveOriginFirstRef } from './git-base-resolver.ts';
import { execArgvCommand } from './shell-utils.ts';
import { assessDeclaredScope } from './task-contract.ts';
import { createGitRepoProbe, predictTouchSetDeterministic } from './touch-set-predictor.ts';
import { GIT_PATH_LIST_MAX_BUFFER, gatherTaskWorkFacts, filterTaskWorkPaths } from './mill-owned-paths.ts';

/** One in-flight task's touch set, as consumed by the picker and plan-queue. */
export interface InFlightTouchSet {
  /** Task id, e.g. "HOK-3230". */
  id: string;
  /** Open PR number for the task; absent for planning or very early coding. */
  prNumber?: number;
  /** Repo-relative paths, sorted and deduped. */
  files: string[];
  /** Worktree HEAD this touch set was computed at (provenance). */
  headSha?: string;
  /** Where `files` came from — actual diff vs predicted (planning phase). */
  source: 'actual' | 'predicted';
  /** Workflow phase at computation time ("coding" | "review" | ... ). */
  phase?: string;
  /**
   * HOK-3373: `'unknown'` when the task's worktree did not resolve to a
   * registered worktree (`task-worktree-resolver`); `files` is then empty and
   * means nothing. See `InFlightTask.touchSet`.
   */
  touchSet?: 'known' | 'unknown';
}

/**
 * Paths ignored on both sides of the overlap check. These are lock files that
 * every merge inherently touches; naming them a conflict would hold every
 * pair of tasks. Mill-owned paths are filtered separately via `gatherTaskWorkFacts`.
 *
 * File-level stub for 3/9 — region-level mapping to functions lives in 4/9.
 */
export const DEFAULT_IGNORE_PATTERNS: readonly string[] = [
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
];

/**
 * True when `path` matches any pattern. A pattern that ends with `/` is a
 * directory prefix (every path under it is ignored); otherwise it's an exact
 * match or basename hit. Lock files are ignored unconditionally here because
 * they are *tracked* and every merge touches them — a different reason from
 * mill-ownership/gitignore state, so this stays a distinct rule and is not
 * absorbed into `isTaskWorkPath` (HOK-3808).
 */
export function isIgnoredPath(
  path: string,
  patterns: readonly string[] = DEFAULT_IGNORE_PATTERNS,
): boolean {
  for (const pattern of patterns) {
    if (pattern.endsWith('/')) {
      if (path.startsWith(pattern)) return true;
      continue;
    }
    if (path === pattern) return true;
    // Match basename for lock files written at any depth.
    const slash = path.lastIndexOf('/');
    if (slash >= 0 && path.slice(slash + 1) === pattern) return true;
  }
  return false;
}

/** Filter out ignored paths; preserves input order. */
export function filterIgnoredFiles(
  files: readonly string[],
  patterns: readonly string[] = DEFAULT_IGNORE_PATTERNS,
): string[] {
  return files.filter((f) => !isIgnoredPath(f, patterns));
}

/**
 * Sorted intersection of two file sets after dropping ignored paths. Empty
 * when every overlapping path is ignored.
 */
export function findFileOverlap(
  candidateFiles: readonly string[],
  inFlightFiles: readonly string[],
  ignorePatterns: readonly string[] = DEFAULT_IGNORE_PATTERNS,
): string[] {
  if (candidateFiles.length === 0 || inFlightFiles.length === 0) return [];
  const inFlightSet = new Set(filterIgnoredFiles(inFlightFiles, ignorePatterns));
  if (inFlightSet.size === 0) return [];
  const result = new Set<string>();
  for (const candidate of filterIgnoredFiles(candidateFiles, ignorePatterns)) {
    if (inFlightSet.has(candidate)) result.add(candidate);
  }
  return [...result].sort();
}

/**
 * Parse an in-flight touch-set JSON file. Returns an array; throws with the
 * path on malformed rows so soft-failing callers can log and fall through.
 */
export function parseInFlightFile(path: string): InFlightTouchSet[] {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (error) {
    throw new Error(`Failed to read in-flight file ${path}: ${(error as Error).message}`);
  }
  return parseInFlightJson(raw, path);
}

/** Pure JSON → InFlightTouchSet[] parser (shared with the TS tool runner). */
export function parseInFlightJson(raw: string, source: string): InFlightTouchSet[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`Failed to parse in-flight JSON from ${source}: ${(error as Error).message}`);
  }
  if (!Array.isArray(parsed)) {
    throw new Error(`In-flight JSON from ${source} must be an array`);
  }
  const result: InFlightTouchSet[] = [];
  for (let index = 0; index < parsed.length; index++) {
    const row = parsed[index];
    if (typeof row !== 'object' || row === null || Array.isArray(row)) {
      throw new Error(`In-flight row at index ${index} in ${source} must be an object`);
    }
    const record = row as Record<string, unknown>;
    if (typeof record.id !== 'string' || record.id.trim() === '') {
      throw new Error(`In-flight row at index ${index} in ${source} must have a non-empty string id`);
    }
    const files = normalizeFiles(record.files, index, source);
    const entry: InFlightTouchSet = {
      id: record.id,
      files,
      source: record.source === 'predicted' ? 'predicted' : 'actual',
    };
    if (typeof record.prNumber === 'number' && Number.isFinite(record.prNumber)) {
      entry.prNumber = record.prNumber;
    }
    if (typeof record.headSha === 'string' && record.headSha.length > 0) {
      entry.headSha = record.headSha;
    }
    if (typeof record.phase === 'string' && record.phase.length > 0) {
      entry.phase = record.phase;
    }
    if (record.touchSet === 'unknown') entry.touchSet = 'unknown';
    result.push(entry);
  }
  return result;
}

function normalizeFiles(raw: unknown, index: number, source: string): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw new Error(`In-flight row at index ${index} in ${source} must have a files array`);
  }
  const out = new Set<string>();
  for (const value of raw) {
    if (typeof value !== 'string' || value.length === 0) continue;
    out.add(value);
  }
  return [...out].sort();
}

/**
 * Augment a queue plan by synthesizing `sharedSurfaceConflicts` edges from
 * the intersection of each backlog candidate's predicted touch set and each
 * in-flight task's touch set ({@link computeInFlightTouchSet}).
 *
 * Pure: no I/O, deterministic ordering, pre-existing edges preserved, and a
 * duplicate `(candidate, in-flight)` pair unions files without duplication.
 */
export function augmentPlanWithInFlight(
  plan: QueuePlan,
  inFlight: readonly InFlightTouchSet[],
  candidateTouchSets: ReadonlyMap<string, readonly string[]>,
  options: { ignorePatterns?: readonly string[] } = {},
): QueuePlan {
  const ignore = options.ignorePatterns ?? DEFAULT_IGNORE_PATTERNS;
  const inFlightById = new Map<string, InFlightTouchSet>();
  for (const task of inFlight) inFlightById.set(task.id, task);

  const existingEdges = plan.sharedSurfaceConflicts ?? [];
  // Index pre-existing edges by their unordered pair for in-place augmentation.
  const edgeByPair = new Map<string, ConflictEdge>();
  const orderedEdges: ConflictEdge[] = [];
  for (const edge of existingEdges) {
    const [a, b] = compareTaskIds(edge.a, edge.b) <= 0 ? [edge.a, edge.b] : [edge.b, edge.a];
    const key = `${a}\u0000${b}`;
    const normalized: ConflictEdge = { ...edge, a, b, files: [...(edge.files ?? [])] };
    edgeByPair.set(key, normalized);
    orderedEdges.push(normalized);
  }

  for (const [candidateId, candidateFiles] of candidateTouchSets.entries()) {
    const candidateFiltered = filterIgnoredFiles(candidateFiles, ignore);
    if (candidateFiltered.length === 0) continue;
    for (const task of inFlight) {
      const overlap = findFileOverlap(candidateFiltered, task.files, ignore);
      if (overlap.length === 0) continue;
      const [a, b] = compareTaskIds(candidateId, task.id) <= 0
        ? [candidateId, task.id]
        : [task.id, candidateId];
      const key = `${a}\u0000${b}`;
      const existing = edgeByPair.get(key);
      if (existing) {
        const merged = new Set<string>(existing.files);
        for (const f of overlap) merged.add(f);
        existing.files = [...merged].sort();
        continue;
      }
      const synthesized: ConflictEdge = {
        a,
        b,
        files: overlap,
        source: 'inferred',
      };
      edgeByPair.set(key, synthesized);
      orderedEdges.push(synthesized);
    }
  }

  // In-flight tasks are not backlog candidates, so they will never appear in
  // candidateTouchSets. The synthesized edge pairs each one with the backlog
  // id — enough for selectLaunchSet's adjacency check — and keeps edge order
  // stable (compareTaskIds, like buildSharedSurfaceConflicts).
  const sortedEdges = [...orderedEdges].sort((x, y) =>
    compareTaskIds(x.a, y.a) || compareTaskIds(x.b, y.b),
  );
  // Preserve inFlightById for callers that want to inspect it later.
  void inFlightById;

  return { ...plan, sharedSurfaceConflicts: sortedEdges };
}

export interface BranchOwnTouchSetOptions {
  /** Registered task worktree (the caller resolved it, HOK-3373). */
  worktree: string;
  /** Integration base; bare names resolve origin-first (`origin/<b>`). */
  baseRef: string;
  /** Pin the base to this commit (the one the monitor keyed its cache on). */
  baseSha?: string;
  /** Pin the head to this commit; defaults to `HEAD`. */
  headSha?: string;
  ignorePatterns?: readonly string[];
}

export interface BranchOwnTouchSet {
  files: string[];
  evidence: BranchDiffEvidence;
}

/**
 * The paths an in-flight task's own branch changes (HOK-3533): the
 * `merge-base..head` diff against the origin-first integration ref, plus
 * staged, unstaged and untracked paths. Base-only changes are never charged
 * to the task, and a stale local integration branch never widens the set.
 * Renames contribute both names. Throws on any git failure: an incomplete
 * set must read as unknown, never as a known (and too narrow) one.
 */
export function computeBranchOwnTouchSet(options: BranchOwnTouchSetOptions): BranchOwnTouchSet {
  const { worktree } = options;
  const baseRef = options.baseSha || resolveOriginFirstRef(worktree, options.baseRef).ref;
  const { entries, evidence } = getBranchOwnChanges({
    repoDir: worktree,
    baseRef,
    headRef: options.headSha || 'HEAD',
  });
  const trackedFiles = new Set<string>();
  const untrackedFiles = new Set<string>();
  for (const entry of entries) {
    trackedFiles.add(entry.path);
    if (entry.previousPath) trackedFiles.add(entry.previousPath);
  }
  const gitLines = (args: string[]): string[] => {
    const result = execArgvCommand('git', args, { cwd: worktree, encoding: 'utf-8' });
    if (result.exitCode !== 0) {
      throw new Error(`git ${args.join(' ')} failed in ${worktree}: ${result.stderr.trim()}`);
    }
    return result.stdout.split('\n').map((line) => line.trim()).filter(Boolean);
  };
  const gitLinesZ = (args: string[]): string[] => {
    const result = execArgvCommand('git', args, { cwd: worktree, encoding: 'utf-8', maxBuffer: GIT_PATH_LIST_MAX_BUFFER });
    if (result.exitCode !== 0) {
      throw new Error(`git ${args.join(' ')} failed in ${worktree}: ${result.stderr.trim()}`);
    }
    return result.stdout.split('\0').filter(Boolean);
  };
  for (const path of gitLines(['diff', '--name-only', 'HEAD'])) trackedFiles.add(path);
  for (const path of gitLines(['diff', '--name-only', '--cached'])) trackedFiles.add(path);
  for (const path of gitLinesZ(['ls-files', '--others', '-z'])) untrackedFiles.add(path);

  // Gather facts for all paths and filter by task-work predicate
  const allPaths = [...trackedFiles, ...untrackedFiles];
  const facts = gatherTaskWorkFacts(worktree, allPaths);
  const filteredPaths = filterTaskWorkPaths(allPaths, facts);

  return {
    files: filterIgnoredFiles(filteredPaths.sort(), options.ignorePatterns ?? DEFAULT_IGNORE_PATTERNS),
    evidence,
  };
}

export interface InFlightTouchSetOptions extends BranchOwnTouchSetOptions {
  /** Task feature dir holding plan.md and the task packet. */
  featureDir: string;
}

export interface ComputedInFlightTouchSet {
  /** `declaredFiles` ∪ `diffFiles`, sorted. */
  files: string[];
  declaredFiles: string[];
  diffFiles: string[];
  /** Where `declaredFiles` came from; `none` when the task names no file at all. */
  declaredSource: 'contract' | 'prediction' | 'none';
  evidence: BranchDiffEvidence;
}

/**
 * The files an in-flight task owns (HOK-3660): its declared scope — the same
 * `task-contract` file list the review scope guard enforces — unioned with its
 * branch's own diff. A task that declares no file list falls back to the
 * packet prediction. The answer does not depend on the workflow stage, so a
 * coder that has not committed yet still owns everything its plan names.
 * Throws on any git failure, like {@link computeBranchOwnTouchSet}.
 */
export function computeInFlightTouchSet(options: InFlightTouchSetOptions): ComputedInFlightTouchSet {
  const { worktree, featureDir } = options;
  const ignore = options.ignorePatterns ?? DEFAULT_IGNORE_PATTERNS;
  const { files: diffFiles, evidence } = computeBranchOwnTouchSet(options);
  const scope = assessDeclaredScope(featureDir);
  const declared = scope.ok ? expandDeclaredPaths(worktree, scope.paths) : predictPacketFiles(worktree, featureDir);
  const declaredFiles = filterIgnoredFiles([...new Set(declared)].sort(), ignore);
  return {
    files: [...new Set([...declaredFiles, ...diffFiles])].sort(),
    declaredFiles,
    diffFiles,
    declaredSource: scope.ok ? 'contract' : declared.length > 0 ? 'prediction' : 'none',
    evidence,
  };
}

/**
 * Declared entries as repo-relative paths, plus the tracked files a declared
 * directory or glob covers: the review scope guard admits those, and the
 * picker compares exact paths. Entries outside the repo are dropped. Declared
 * paths that don't exist (to match the candidate side's fileExists gate) and
 * all paths failing the task-work filter (mill-owned untracked, gitignored
 * untracked) are dropped.
 */
/**
 * Exported for REQ-F3's cross-builder parity test (`touch-set-path-filter.test.ts`):
 * the declared half must agree with `predictTouchSetDeterministic` (the
 * candidate side) on the same literal entries and worktree state.
 */
export function expandDeclaredPaths(worktree: string, entries: readonly string[]): string[] {
  const paths = entries
    .filter((entry) => !isAbsolute(entry))
    .map((entry) => posix.normalize(entry))
    .filter((path) => path !== '.' && path !== './' && path !== '..' && !path.startsWith('../'));
  if (paths.length === 0) return [];
  const args = ['ls-files', '-z', '--', ...paths];
  const result = execArgvCommand('git', args, { cwd: worktree, encoding: 'utf-8' });
  if (result.exitCode !== 0) {
    throw new Error(`git ls-files failed in ${worktree}: ${result.stderr.trim()}`);
  }
  const globExpanded = result.stdout.split('\0').filter(Boolean);

  // A literal entry must exist on disk to match the candidate side's
  // `fileExists` gate (`touch-set-predictor.ts`); a directory/glob entry's
  // expansion from `git ls-files` above is always tracked, so it passes
  // trivially without this check.
  const literalExisting = paths.filter((path) => {
    try {
      return statSync(join(worktree, path)).isFile();
    } catch {
      return false;
    }
  });
  const expanded = [...new Set([...literalExisting, ...globExpanded])];

  // Filter by task-work predicate: keep tracked paths, drop untracked mill-owned and gitignored
  const facts = gatherTaskWorkFacts(worktree, expanded);
  return filterTaskWorkPaths(expanded, facts);
}

function predictPacketFiles(worktree: string, featureDir: string): string[] {
  const read = (name: string): string => {
    const path = join(featureDir, name);
    return existsSync(path) ? readFileSync(path, 'utf8') : '';
  };
  const text = read('task-packet.md') || `${read('task-packet-header.md')}\n${read('task-packet-details.md')}`;
  if (!text.trim()) return [];
  return predictTouchSetDeterministic({ id: 'in-flight-task', description: text }, createGitRepoProbe(worktree))
    .entries.map((entry) => entry.path);
}
