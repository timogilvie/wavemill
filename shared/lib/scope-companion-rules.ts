/**
 * Invariant companion rules for the review scope guard (HOK-3545).
 *
 * Some repo invariants require a second file to change alongside the first:
 * a schema edit regenerates its validators, a new `WAVEMILL_*` variable gets a
 * flag-baseline row, a new condition-keyed marker is registered with the
 * reconciler, a new tracked job kind joins the job registry. A reviewer who
 * makes the first change has to make the second, so the guard admits the
 * companion — but only while the change that triggers it is in the diff. A
 * ratchet allowlist count lowered for a file the task already changed is
 * admitted alongside that file.
 * Admission is conditional on purpose: always admitting the reconciler or the
 * job registry would widen every task's scope.
 *
 * NEVER duplicate this list; add a rule here. Rules are pure: they see the
 * changed paths and the added diff lines and return companion entries.
 * An entry ending in `/` admits every path under that directory.
 */

export interface ScopeCompanionContext {
  /** Every path the branch changes (committed, staged and working tree). */
  changedPaths: readonly string[];
  /** Added diff lines, without the leading `+`, keyed by the file they were added to. */
  addedLines: ReadonlyMap<string, readonly string[]>;
  /** Removed diff lines, without the leading `-`, keyed by their source file. */
  removedLines: ReadonlyMap<string, readonly string[]>;
}

export interface ScopeCompanionRule {
  id: string;
  /** The invariant doc that requires the companion. */
  invariantDoc: string;
  /** Companion entries admitted when the trigger is in the diff; [] otherwise. */
  companions(ctx: ScopeCompanionContext): string[];
}

export interface RuleAdmittedPath {
  path: string;
  ruleId: string;
}

const SCHEMA_SOURCE = /^(?:shared\/schemas\/[^/]+\.schema\.json|wavemill-config\.schema\.json|shared\/lib\/eval-schema\.json)$/;
const FEATURE_FLAG = /\bWAVEMILL_[A-Z0-9_]+\b/;
const MARKER_WRITE = /\bmarker_write\b|\bwriteMarker\(|--expires-on\b/;
const TRACKED_JOB_LAUNCH = /\blaunch_tracked_job\b/;
const RATCHET_ALLOWLIST_FILE = /^tools\/.*-allowlist\.txt$/;

function anyAddedLine(
  ctx: ScopeCompanionContext,
  pattern: RegExp,
  excludePaths: readonly string[] = [],
): boolean {
  for (const [path, lines] of ctx.addedLines) {
    if (excludePaths.includes(path)) continue;
    if (lines.some((line) => pattern.test(line))) return true;
  }
  return false;
}

const FEATURE_FLAG_COMPANIONS = ['tools/feature-flags-baseline.txt', 'docs/feature-flags.md'];
const CONDITION_MARKER_COMPANIONS = ['shared/lib/condition-reconciler.sh', 'tests/marker-clear-allowlist.txt'];
const TRACKED_JOB_COMPANIONS = ['shared/lib/job-tracker.ts'];

function ratchetCountEntry(line: string): { target: string; count: number } | null {
  const body = line.split('#', 1)[0].trim();
  const match = /^(\S+)\s+(\d+)$/.exec(body);
  return match ? { target: match[1], count: Number(match[2]) } : null;
}

function ratchetAllowlistCompanions(ctx: ScopeCompanionContext): string[] {
  const removedCounts = new Map<string, number[]>();
  for (const [path, lines] of ctx.removedLines) {
    if (!RATCHET_ALLOWLIST_FILE.test(path)) continue;
    for (const line of lines) {
      const entry = ratchetCountEntry(line);
      if (!entry) continue;
      const key = `${path}\0${entry.target}`;
      removedCounts.set(key, [...(removedCounts.get(key) ?? []), entry.count]);
    }
  }
  const admitted: string[] = [];
  for (const [path, lines] of ctx.addedLines) {
    if (!RATCHET_ALLOWLIST_FILE.test(path)) continue;
    const targetsChangedFile = lines.some((line) => {
      const entry = ratchetCountEntry(line);
      if (!entry || !ctx.changedPaths.includes(entry.target)) return false;
      const removed = removedCounts.get(`${path}\0${entry.target}`) ?? [];
      return removed.some((count) => entry.count < count);
    });
    if (targetsChangedFile) admitted.push(path);
  }
  return admitted;
}

export const SCOPE_COMPANION_RULES: readonly ScopeCompanionRule[] = [
  {
    id: 'schema-validators',
    invariantDoc: 'docs/invariants/workflow-state-shape.md',
    companions: (ctx) => (ctx.changedPaths.some((path) => SCHEMA_SOURCE.test(path))
      ? ['shared/validators/', 'shared/lib/schema-validators.ts']
      : []),
  },
  {
    id: 'feature-flags',
    invariantDoc: 'docs/invariants/feature-flags.md',
    companions: (ctx) => (anyAddedLine(ctx, FEATURE_FLAG, FEATURE_FLAG_COMPANIONS) ? FEATURE_FLAG_COMPANIONS : []),
  },
  {
    id: 'condition-markers',
    invariantDoc: 'docs/invariants/condition-markers.md',
    companions: (ctx) => (anyAddedLine(ctx, MARKER_WRITE, CONDITION_MARKER_COMPANIONS) ? CONDITION_MARKER_COMPANIONS : []),
  },
  {
    id: 'tracked-job-kinds',
    invariantDoc: 'docs/invariants/monitor-hot-pass.md',
    companions: (ctx) => (anyAddedLine(ctx, TRACKED_JOB_LAUNCH, TRACKED_JOB_COMPANIONS) ? TRACKED_JOB_COMPANIONS : []),
  },
  {
    id: 'ratchet-allowlist',
    invariantDoc: 'docs/invariants/scope-stop-record.md',
    companions: ratchetAllowlistCompanions,
  },
];

function entryMatches(entry: string, path: string): boolean {
  return entry.endsWith('/') ? path.startsWith(entry) : path === entry;
}

/**
 * The candidate paths a rule admits, each with the first rule that admitted
 * it. A companion never admits itself: its own added lines are excluded from
 * the trigger, so editing the reconciler alone does not put the reconciler in
 * scope.
 */
export function admitCompanionPaths(
  candidatePaths: readonly string[],
  ctx: ScopeCompanionContext,
  rules: readonly ScopeCompanionRule[] = SCOPE_COMPANION_RULES,
): RuleAdmittedPath[] {
  const admitted = new Map<string, string>();
  for (const rule of rules) {
    const entries = rule.companions(ctx);
    if (entries.length === 0) continue;
    for (const path of candidatePaths) {
      if (!admitted.has(path) && entries.some((entry) => entryMatches(entry, path))) {
        admitted.set(path, rule.id);
      }
    }
  }
  return [...admitted.entries()]
    .map(([path, ruleId]) => ({ path, ruleId }))
    .sort((a, b) => a.path.localeCompare(b.path));
}

/**
 * Parse `git diff -U0` output into added lines keyed by destination path.
 * Lines of deleted files (`+++ /dev/null`) are dropped.
 */
export function parseAddedLines(diffOutput: string): Map<string, string[]> {
  const added = new Map<string, string[]>();
  let current: string | null = null;
  for (const line of diffOutput.split('\n')) {
    if (line.startsWith('+++ ')) {
      const target = line.slice(4).trim();
      current = target === '/dev/null' ? null : target.replace(/^b\//, '');
      continue;
    }
    if (line.startsWith('diff --git ')) {
      current = null;
      continue;
    }
    if (current && line.startsWith('+')) {
      const list = added.get(current) ?? [];
      list.push(line.slice(1));
      added.set(current, list);
    }
  }
  return added;
}

/** Parse `git diff -U0` output into removed lines keyed by source path. */
export function parseRemovedLines(diffOutput: string): Map<string, string[]> {
  const removed = new Map<string, string[]>();
  let current: string | null = null;
  for (const line of diffOutput.split('\n')) {
    if (line.startsWith('--- ')) {
      const source = line.slice(4).trim();
      current = source === '/dev/null' ? null : source.replace(/^a\//, '');
      continue;
    }
    if (line.startsWith('diff --git ')) {
      current = null;
      continue;
    }
    if (current && line.startsWith('-')) {
      const list = removed.get(current) ?? [];
      list.push(line.slice(1));
      removed.set(current, list);
    }
  }
  return removed;
}

/** Merge several added-line maps (committed, staged, working tree). */
export function mergeAddedLines(...maps: ReadonlyMap<string, readonly string[]>[]): Map<string, string[]> {
  const merged = new Map<string, string[]>();
  for (const map of maps) {
    for (const [path, lines] of map) {
      merged.set(path, [...(merged.get(path) ?? []), ...lines]);
    }
  }
  return merged;
}
