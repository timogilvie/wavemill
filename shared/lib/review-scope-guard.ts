import { parseGhJsonOutput } from './gh-json-output.ts';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import { buildTaskContract, type TaskContractField } from './task-contract.ts';
import { escapeShellArg, execShellCommand } from './shell-utils.ts';
import {
  detectCrossPrReverts,
  filterUnacknowledgedReverts,
  parseRevertAcknowledgements,
  type CrossPrRevertFinding,
} from './cross-pr-revert-detector.ts';
import { resolveBranchDiffBase } from './git-branch-changes.ts';
import {
  INTEGRATION_DEFAULTS,
  getIntegrationConfig,
  getReviewMergeConfig,
  loadWavemillConfig,
} from './config.ts';
import { resolveDefaultBaseRef } from './git-base-resolver.ts';
import {
  admitCompanionPaths,
  mergeAddedLines,
  parseAddedLines,
  type RuleAdmittedPath,
} from './scope-companion-rules.ts';
import { classifyAllowlistEdit, isGuardAllowlistPath } from '../../tools/lib/source-guard.ts';

type ShellRunner = (cmd: string, opts?: { encoding?: string; cwd?: string }) => string;

export const REVIEW_SCOPE_GUARD_NO_COMMIT_MESSAGE =
  'No review commit may be created until every out-of-scope staged path is unstaged or reverted.';

/**
 * Remediation for violations that live in committed history rather than the
 * index. Telling the operator to "unstage" a committed path is an impossible
 * instruction on a clean index (HOK-2913) — the applicable actions are
 * reverting the offending commit or restoring the scoped file state.
 */
export const REVIEW_SCOPE_GUARD_COMMITTED_REMEDY_MESSAGE =
  'Out-of-scope changes are already committed on this branch (there is nothing staged to unstage): '
  + 'revert the offending commit(s) or restore the scoped file state before any further review progress.';

export const REVIEW_SCOPE_GUARD_UNVERIFIED_MESSAGE =
  'No review commit may be created because the review scope guard could not verify staged scope.';

/**
 * Printed when scope passed but no PR exists for the branch yet. This is the
 * normal pre-PR state, never a policy violation: review-fix commits and PR
 * creation may proceed exactly as for a plain pass.
 */
export const REVIEW_SCOPE_GUARD_NO_PR_MESSAGE =
  'No PR exists for this branch yet (normal before PR creation — not a policy violation). '
  + 'Scope was fully evaluated; review-fix commits and PR creation may proceed.';

export const REVIEW_SCOPE_GUARD_EXIT_OK = 0;
export const REVIEW_SCOPE_GUARD_EXIT_POLICY = 1;
export const REVIEW_SCOPE_GUARD_EXIT_TOOL = 2;
/** Scope passed but no PR exists for the branch yet — proceed as for exit 0. */
export const REVIEW_SCOPE_GUARD_EXIT_NO_PR = 3;

/**
 * Files our own rules demand during review (HOK-3456).
 *
 * CLAUDE.md "Test Registration" names the test runner / check-shell files.
 * tools/prompts/{coding-phase,review-general,review-general-scoped}.md and
 * shared/lib/native-agent/launch-coding.ts name golden journeys and
 * incident replay fixtures. tools/check-ci-command-map-drift.ts and the
 * journey matrix in `.github/workflows/ci.yml` register a new journey.
 *
 * Every entry is rooted at the repo and uses POSIX separators. The guard
 * matches each incoming path against this list in three shapes:
 *   - exact match (e.g. `tests/run-unit-tests.sh`)
 *   - directory prefix (trailing `/`, e.g. `tests/journeys/`)
 *   - `.github/workflows/ci.yml`, which is subject to the structural
 *     check in `isAllowedCiYmlDiff()` (journey-entry additions, journey→shard
 *     migration, and post-migration shard-count recalibration).
 *
 * NEVER duplicate this list. `tools/check-required-files-list.ts` enforces
 * single-source-of-truth; add new entries here, not elsewhere.
 */
export const REQUIRED_PATHS: readonly string[] = [
  // Test registration (CLAUDE.md "Test Registration")
  'tests/run-shell-suite.sh',
  'tests/run-unit-tests.sh',
  'tests/run-custom-tests.sh',
  'tests/check-shell.sh',
  'tests/ci-test-weights.json',
  // Golden journeys and their fakes (HOK-3227/3228)
  'tests/journeys/',
  'tests/fakes/',
  // Incident replay fixtures (HOK-3231)
  'tests/fixtures/incident-replay/real/',
  // CI matrix for journey registration — structurally narrowed below
  '.github/workflows/ci.yml',
];

const TEST_COMPANION_PATTERN = /^(?<base>.+)\.(?:test|spec)\.(?<ext>ts|tsx|js|jsx|mjs|cjs|sh)$/;

export const REVIEW_SCOPE_VIOLATION_CATEGORY = 'scope-violation' as const;

export function isScopeGuardFinding(value: unknown): boolean {
  if (value === REVIEW_SCOPE_VIOLATION_CATEGORY) return true;
  const finding = value && typeof value === 'object' ? value as { category?: unknown; severity?: unknown } : undefined;
  return finding?.category === REVIEW_SCOPE_VIOLATION_CATEGORY
    // Historical review tool iterations recorded guard refusals as
    // `review-scope`; keep those blockers owned by the guard. New refusals use
    // the canonical category above, while unverifiable warnings remain warnings.
    || (finding?.category === 'review-scope' && finding.severity !== 'warning');
}

export interface ReviewScopeGuardFinding {
  severity: 'blocker' | 'warning';
  /**
   * Machine-readable discriminant so callers can react differently to the
   * three failure classes without parsing messages:
   * - 'violation': positive evidence of an out-of-scope change (unexpected
   *   path, exceeded deletion budget, unacknowledged cross-PR revert).
   * - 'missing-authority': a scope authority (feature directory, baseline
   *   artifact, declared Files to Modify) could not be resolved, so the
   *   corresponding check could not run. Not evidence of a violation.
   * - 'error': infrastructure failure (git/contract collection threw); the
   *   check ran but could not complete, so its result is unknown.
   *
   * HOK-2887 derives scope from git merge-base, so 'missing-authority' should
   * now be rare -- but the distinction is kept because collapsing it into a
   * blocker is what stalled HOK-2884 for 18 hours (HOK-2889).
   */
  kind?: 'violation' | 'missing-authority' | 'error';
  /**
   * Where the offending change was observed. Drives remediation wording:
   * 'staged'/'working-tree' violations can be unstaged or reverted in place;
   * 'committed' violations already live in branch history, where "unstage" is
   * an impossible instruction (HOK-2913).
   */
  observedIn?: 'staged' | 'working-tree' | 'committed';
  category: 'review-scope' | typeof REVIEW_SCOPE_VIOLATION_CATEGORY | 'deletion-budget' | 'cross-pr-revert';
  path?: string;
  status?: string;
  message: string;
  details?: Record<string, unknown>;
}

export interface ReviewScopeGuardToolError {
  commandClass: string;
  command: string;
  exitCode?: number;
  stderr: string;
}

export interface ReviewScopeGuardResult {
  /** True only when status is 'pass'. Kept for existing consumers. */
  ok: boolean;
  /**
   * Three-way outcome: 'pass' (no policy violations), 'fail' (at least one
   * blocker finding), 'error' (the guard could not verify scope — a tool or
   * git failure, never to be treated as a pass OR as a policy violation).
   */
  status: 'pass' | 'fail' | 'error';
  baselinePaths: string[];
  declaredScope: string[];
  baselineSource: string;
  /**
   * True only when a persisted baseline artifact supplied the scope. The
   * git-derived merge-base fallback also populates `baselineSource`, so that
   * string cannot be used to decide whether real scope authority exists.
   */
  baselineIsArtifact: boolean;
  featureDir: string | null;
  /** Integration ref used to derive the merge base. */
  integrationRef: string;
  /** Merge base between the integration ref and headRef (null on error). */
  mergeBase: string | null;
  /** Files this task has already touched (diff mergeBase..headRef). */
  taskPaths: string[];
  /** Files currently staged in the index. */
  stagedPaths: string[];
  /** Staged/working-tree companions admitted by the companion allowlist. */
  allowedCompanionPaths: string[];
  /**
   * Paths admitted by an invariant companion rule (HOK-3545,
   * `scope-companion-rules.ts`) because the change that requires them is in
   * the diff.
   */
  ruleAdmittedPaths: RuleAdmittedPath[];
  /** Paths that produced review-scope blocker findings. */
  outOfScopePaths: string[];
  findings: ReviewScopeGuardFinding[];
  crossPrReverts: CrossPrRevertFinding[];
  /**
   * Outcome of the branch PR lookup (REQ-F5, HOK-2913): 'found' when `gh pr
   * view` resolved a PR, 'none' when gh positively reported no PR for the
   * branch, 'unavailable' when the lookup could not run (gh missing, no
   * remote, network failure). Never influences pass/fail — "no PR yet" is the
   * normal pre-PR state, not a policy violation.
   */
  prLookup?: 'found' | 'none' | 'unavailable';
  /** PR number when prLookup is 'found'. */
  prNumber?: number | null;
  /** Human-readable one-line outcome summary. */
  message: string;
  /** Populated only when status is 'error'. */
  toolError?: ReviewScopeGuardToolError;
}

export interface ReviewScopeGuardOptions {
  repoDir: string;
  featureDir?: string;
  sinceCommit?: string;
  sinceCommitSource?: 'launch-base' | 'explicit';
  baseRef?: string;
  headRef?: string;
  /** Explicit integration ref override for merge-base derivation. */
  integrationRef?: string;
  includeWorkingTree?: boolean;
  acknowledgementText?: string;
  maxRecentMerges?: number;
  writeBaseline?: boolean;
  shellRunner?: ShellRunner;
}

interface NameStatusEntry {
  status: string;
  path: string;
}

interface NumstatEntry {
  path: string;
  additions: number;
  deletions: number;
}

export interface ReviewScopeBaseline {
  version: 1;
  createdAt: string;
  source: string;
  sinceCommit: string;
  headRef: string;
  paths: string[];
  provenance?: ReviewScopeBaselineProvenance;
  baseRef?: string;
}

export type ReviewScopeBaselineProvenance =
  | 'launch-base'
  | 'remote-merge-base'
  | 'local-merge-base-fallback'
  | 'explicit-since-commit';

const BASELINE_FILE = '.review-scope-baseline.json';
const BASELINE_HISTORY_FILE = '.review-scope-baseline.history.jsonl';

/**
 * Append a baseline entry to the history file.
 * Used by both refreshLaunchBaseBaseline and archive_review_scope_baseline.
 */
export function appendBaselineHistory(baselinePath: string, entry: any): void {
  appendFileSync(
    join(dirname(baselinePath), BASELINE_HISTORY_FILE),
    `${JSON.stringify(entry)}\n`,
    'utf-8',
  );
}
const DEFAULT_DELETION_RATIO = 3;
const DEFAULT_DELETION_FLOOR = 50;

function isRequiredPath(path: string): boolean {
  return REQUIRED_PATHS.some((required) => {
    if (required === '.github/workflows/ci.yml') {
      return path === required;
    }
    if (required.endsWith('/')) {
      return path.startsWith(required);
    }
    return path === required || path.startsWith(`${required}/`);
  });
}

const JOURNEY_MATRIX_LINE_RE = /^(\s*)journey:\s*\[(?<entries>[^\]]*)\]\s*$/m;
// allow-feature-flag: structural sentinel used only for byte-for-byte ci.yml comparison, not an env flag.
const JOURNEY_MATRIX_SENTINEL = '__WAVEMILL_JOURNEY_MATRIX__';
// Job names that change during the journey→shard migration (HOK-3689).
const MIGRATION_CHANGED_JOBS = new Set(['journeys', 'journeys-required']);

/**
 * Structural check for `.github/workflows/ci.yml` (HOK-3456, HOK-3689).
 *
 * Three cases are allowed; all others fail closed:
 *
 * 1. Pre-migration (both have `journey:` matrix): only entries may be added.
 * 2. Migration (base has `journey:`, head has shard-based journeys — HOK-3689):
 *    allowed when only the `journeys` and `journeys-required` job blocks change.
 * 3. Post-migration (neither has `journey:`): allowed when only the shard list
 *    in the `journeys` job changes (shard count recalibration).
 */
function isAllowedCiYmlDiff(
  repoDir: string,
  baseRef: string,
  headRef: string,
  shellRunner: ShellRunner,
): boolean {
  let baseText: string;
  let headText: string;
  try {
    baseText = runGitChecked(
      shellRunner,
      repoDir,
      `git show ${escapeShellArg(`${baseRef}:.github/workflows/ci.yml`)}`,
      'git-show-ci-yml-base',
    );
    headText = runGitChecked(
      shellRunner,
      repoDir,
      `git show ${escapeShellArg(`${headRef}:.github/workflows/ci.yml`)}`,
      'git-show-ci-yml-head',
    );
  } catch {
    return false;
  }

  const baseJourneyMatch = JOURNEY_MATRIX_LINE_RE.exec(baseText);
  const headJourneyMatch = JOURNEY_MATRIX_LINE_RE.exec(headText);

  // Case 1: Both have journey matrix — only entries may be added (original rule).
  if (baseJourneyMatch && headJourneyMatch) {
    const baseEntries = parseJourneyMatrixEntries(baseJourneyMatch.groups?.entries ?? '');
    const headEntries = parseJourneyMatrixEntries(headJourneyMatch.groups?.entries ?? '');

    const normalizedBase = baseText.replace(JOURNEY_MATRIX_LINE_RE, `$1${JOURNEY_MATRIX_SENTINEL}`);
    const normalizedHead = headText.replace(JOURNEY_MATRIX_LINE_RE, `$1${JOURNEY_MATRIX_SENTINEL}`);

    if (normalizedBase !== normalizedHead) {
      return false;
    }

    for (const entry of baseEntries) {
      if (!headEntries.has(entry)) {
        return false;
      }
    }

    return true;
  }

  // Case 2: Migration from journey matrix to shard-based journeys (HOK-3689).
  // Allow when only the journeys and journeys-required job blocks change.
  if (baseJourneyMatch && !headJourneyMatch) {
    return ciYmlOnlyJobBlocksChanged(baseText, headText, MIGRATION_CHANGED_JOBS);
  }

  // Case 3: Post-migration (neither has journey matrix).
  // Allow when only the `journeys` and `journeys-required` job blocks change
  // (shard count recalibration, step tweaks). The inner check is coarse —
  // any edit inside those blocks passes structurally; semantic scope is left
  // to the LLM reviewer. See ciYmlOnlyJobBlocksChanged for the exact contract.
  if (!baseJourneyMatch && !headJourneyMatch) {
    return ciYmlOnlyJobBlocksChanged(baseText, headText, MIGRATION_CHANGED_JOBS);
  }

  return false;
}

/**
 * Strip trailing blank lines and comment-only lines from a job block.
 *
 * Job blocks are sliced from the jobs section at job-name boundaries
 * (`  <name>:\n`), so any blank lines or `# ...` comments that visually
 * introduce the NEXT job end up at the tail of the CURRENT block.  Stripping
 * them before comparison prevents a "migration comment update" on the
 * next-job preamble from being counted as a change to the current job.
 */
function normalizeJobBlock(block: string): string {
  const lines = block.split('\n');
  let end = lines.length;
  while (end > 0) {
    const trimmed = lines[end - 1].trim();
    if (trimmed === '' || trimmed.startsWith('#')) {
      end--;
    } else {
      break;
    }
  }
  return lines.slice(0, end).join('\n');
}

/**
 * Returns true if only the named job blocks differ between base and head.
 * Preamble (header lines up to the first job name) and all other job blocks
 * must be byte-identical (modulo trailing blank/comment lines that introduce
 * the following job).
 *
 * Within the allowed job blocks, any edit passes this coarse structural check
 * — including step changes, new env vars, or matrix shape changes beyond the
 * shard list. The LLM reviewer is responsible for judging semantic scope of
 * edits inside those blocks; this guard only enforces that no OTHER job in
 * ci.yml was touched.
 */
function ciYmlOnlyJobBlocksChanged(
  baseText: string,
  headText: string,
  allowedChangedJobs: ReadonlySet<string>,
): boolean {
  const base = extractCiYmlJobBlocks(baseText);
  const head = extractCiYmlJobBlocks(headText);

  if (base.preamble !== head.preamble) return false;

  for (const [name, block] of base.jobs) {
    if (!allowedChangedJobs.has(name) && normalizeJobBlock(head.jobs.get(name) ?? '') !== normalizeJobBlock(block)) return false;
  }
  for (const name of head.jobs.keys()) {
    if (!allowedChangedJobs.has(name) && !base.jobs.has(name)) return false;
  }

  return true;
}

/**
 * Split a ci.yml into a preamble and per-job blocks.
 *
 * The preamble extends from the start of the file through any content between
 * `jobs:\n` and the first `  <name>:\n` match (inter-header comments, blank
 * lines). Previously that content was silently dropped, so an edit to a
 * comment directly beneath the `jobs:` header passed the per-job check even
 * though no job block owned it.
 */
function extractCiYmlJobBlocks(text: string): { preamble: string; jobs: Map<string, string> } {
  const jobsHeaderRe = /^jobs:\n/m;
  const jobsHeaderMatch = jobsHeaderRe.exec(text);
  if (!jobsHeaderMatch) return { preamble: text, jobs: new Map() };

  const jobsHeaderEnd = jobsHeaderMatch.index + jobsHeaderMatch[0].length;
  const jobsSection = text.slice(jobsHeaderEnd);

  // Jobs are indented with exactly 2 spaces: `  <name>:` followed by newline.
  const jobNameRe = /^  ([a-zA-Z][a-zA-Z0-9_-]*):\n/gm;
  const jobs = new Map<string, string>();
  let lastJobName: string | null = null;
  let lastJobStart = 0;
  let firstJobOffset = -1;

  let match: RegExpExecArray | null;
  while ((match = jobNameRe.exec(jobsSection)) !== null) {
    if (lastJobName !== null) {
      jobs.set(lastJobName, jobsSection.slice(lastJobStart, match.index));
    } else {
      firstJobOffset = match.index;
    }
    lastJobName = match[1];
    lastJobStart = match.index;
  }
  if (lastJobName !== null) {
    jobs.set(lastJobName, jobsSection.slice(lastJobStart));
  }

  const preambleEnd = firstJobOffset >= 0 ? jobsHeaderEnd + firstJobOffset : text.length;
  const preamble = text.slice(0, preambleEnd);

  return { preamble, jobs };
}

function parseJourneyMatrixEntries(csv: string): Set<string> {
  const entries = new Set<string>();
  for (const part of csv.split(',')) {
    const trimmed = part.trim();
    if (trimmed) {
      entries.add(trimmed);
    }
  }
  return entries;
}

export const reviewScopeGuardDeps = {
  buildTaskContract,
  detectCrossPrReverts,
  execShellCommand,
};

/**
 * Raised when a git/tool invocation on the scope-resolution critical path
 * fails. Distinct from a policy violation: callers surface it as "scope is
 * unverified" (exit 2), never as a pass and never as an out-of-scope finding.
 */
class ReviewScopeGuardToolFailure extends Error {
  readonly toolError: ReviewScopeGuardToolError;

  constructor(toolError: ReviewScopeGuardToolError) {
    super(toolError.stderr || `${toolError.commandClass} failed`);
    this.toolError = toolError;
  }
}

/**
 * Validate that review-iteration changes stay within task scope.
 *
 * Scope is layered from every available signal (HOK-2887):
 *
 * - **Git-derived task paths** (always computed, no configuration needed):
 *   the merge base against the integration ref defines "files this task has
 *   already touched". This is the fallback that makes the guard evaluate in
 *   any worktree, with no task packet and no baseline artifact.
 * - **Baseline artifact paths** where a featureDir + baseline resolve; when a
 *   baseline exists it *narrows* the committed-diff check back to the
 *   task-owned set (the original #1242 behavior).
 * - **Declared scope matchers** from the task contract, where available —
 *   this is what still admits a legitimately new, packet-declared file.
 * - **Companion allowlist**: `foo.test.ts` when `foo.ts` is in scope, and
 *   only then the test-registration runner files.
 *
 * The staged index is where the git-derived scope bites: staged paths are not
 * yet in HEAD, so an out-of-scope staged change is refused *before* a commit
 * exists (the HOK-2880/#1243 failure was remediation after the commit).
 *
 * Git failures on the critical path (the staged index, or scope derivation
 * when no baseline/declared-scope fallback exists) return `status: 'error'`
 * with a `toolError` — unverified is never reported as a pass or as a
 * violation. When git-derived scope fails but a baseline or declared scope is
 * available, the guard degrades to those signals and notes it as a warning.
 */
export function validateReviewScope(options: ReviewScopeGuardOptions): ReviewScopeGuardResult {
  const repoDir = resolve(options.repoDir);
  const shellRunner = options.shellRunner ?? reviewScopeGuardDeps.execShellCommand;
  const headRef = options.headRef ?? 'HEAD';
  const findings: ReviewScopeGuardFinding[] = [];
  let integrationRef = options.integrationRef?.trim() || INTEGRATION_DEFAULTS.integrationBranch;

  try {
    // ── Staged index (critical path — failures are tool errors) ──
    const stagedPaths = normalizeGitPaths(
      splitNullDelimited(runGitChecked(
        shellRunner,
        repoDir,
        'git diff --cached --name-only -z',
        'git-diff-staged',
      )),
      'staged index',
    );

    // ── Git-derived scope: merge base against the integration ref ──
    // Best-effort when other scope signals exist; a failure here is only
    // fatal (status 'error') when no baseline/declared scope can stand in.
    let mergeBase: string | null = null;
    let integrationKind: 'remote' | 'local' | null = null;
    let taskPaths: string[] = [];
    let gitScopeFailure: ReviewScopeGuardToolFailure | null = null;
    try {
      const resolvedIntegration = resolveIntegrationBaseRef(repoDir, options.integrationRef, shellRunner);
      integrationRef = resolvedIntegration.ref;
      integrationKind = resolvedIntegration.kind;
      mergeBase = runGitChecked(
        shellRunner,
        repoDir,
        `git merge-base ${escapeShellArg(integrationRef)} ${escapeShellArg(headRef)}`,
        'git-merge-base',
      ).trim();
      if (!mergeBase) {
        throw new ReviewScopeGuardToolFailure({
          commandClass: 'git-merge-base',
          command: `git merge-base ${integrationRef} ${headRef}`,
          stderr: `git merge-base returned an empty merge base for ${integrationRef} and ${headRef}`,
        });
      }
      taskPaths = normalizeGitPaths(
        splitNullDelimited(runGitChecked(
          shellRunner,
          repoDir,
          `git diff --name-only -z ${escapeShellArg(mergeBase)} ${escapeShellArg(headRef)}`,
          'git-diff-task-scope',
        )),
        'task scope',
      );
    } catch (error) {
      if (!(error instanceof ReviewScopeGuardToolFailure)) {
        throw error;
      }
      gitScopeFailure = error;
      mergeBase = null;
      integrationKind = null;
      taskPaths = [];
    }

    // ── Optional narrowing signals (featureDir / baseline / declared scope) ──
    const featureDir = resolveFeatureDir(repoDir, options.featureDir, shellRunner);
    const declaredScope = featureDir ? loadDeclaredScope(featureDir, findings) : [];
    const baseline = featureDir
      ? loadOrCreateBaseline({
        repoDir,
        featureDir,
        sinceCommit: options.sinceCommit,
        sinceCommitSource: options.sinceCommitSource,
        headRef,
        writeBaseline: options.writeBaseline ?? true,
        shellRunner,
      })
      : null;
    // A launch-base baseline goes stale once the branch merges its base
    // (HOK-3119): advance it to the live remote merge-base when that is
    // strictly newer. The on-disk artifact is left untouched.
    const advancedBaseline = baseline
      ? advanceLaunchBaseBaseline({
        repoDir,
        baseline,
        mergeBase,
        integrationKind,
        headRef,
        shellRunner,
      })
      : null;
    const baselinePaths = advancedBaseline?.paths ?? baseline?.paths ?? [];

    if (gitScopeFailure) {
      // No fallback signal at all: scope is genuinely unverifiable.
      if (!baseline && declaredScope.length === 0) {
        throw gitScopeFailure;
      }
      findings.push({
        severity: 'warning',
        category: 'review-scope',
        kind: 'error',
        message:
          'Git-derived task scope is unavailable ' +
          `(${gitScopeFailure.toolError.commandClass}: ${gitScopeFailure.toolError.stderr}); ` +
          'evaluating against the task baseline and declared scope only.',
      });
    }

    const rawBaseRef = options.baseRef
      ?? options.sinceCommit
      ?? advancedBaseline?.sinceCommit
      ?? baseline?.sinceCommit
      ?? mergeBase
      ?? null;
    // Normalize the base to `merge-base(base, head)` so every downstream diff
    // reflects the branch's own commits, not files the base has gained since
    // the branch point. Healthy case (sinceCommit/launch-base SHAs that are
    // ancestors of head): `merge-base(sha, head) === sha`, so this is a no-op.
    // (HOK-3091 — detector self-normalizes too, but the scope-guard's
    // committed-diff and deletion-budget checks share the same base and must
    // stay consistent with it.)
    let baseRef: string | null = rawBaseRef;
    if (rawBaseRef) {
      try {
        baseRef = resolveBranchDiffBase({
          repoDir,
          baseRef: rawBaseRef,
          headRef,
          shellRunner,
        }).mergeBaseSha;
      } catch {
        // Fall back to the raw ref; individual git callers below have their own
        // ReviewScopeGuardToolFailure handling for a genuinely bad ref.
        baseRef = rawBaseRef;
      }
    }
    const baselineSource = advancedBaseline?.source
      ?? baseline?.source
      ?? (mergeBase ? `git merge-base ${integrationRef} (${mergeBase})` : 'unresolved');

    const taskPathSet = new Set(taskPaths);
    const baselineSet = new Set(baselinePaths);
    const scopeMatchers = buildScopeMatchers(declaredScope);

    // When a baseline artifact exists it defines the committed-diff scope
    // (task-owned files recorded before review iterations); without one, the
    // git-derived task paths are the scope — which makes the committed check
    // pass by construction and leaves enforcement to the staged-index check.
    const committedScopeSet = baseline ? baselineSet : taskPathSet;

    const includeWorkingTree = options.includeWorkingTree ?? false;
    const committedEntries = baseRef
      ? collectCommittedEntries(repoDir, baseRef, headRef, shellRunner)
      : [];
    // Never []: with no baseline the committed check passes by construction, so
    // dropping the staged index too would leave the guard with nothing to
    // evaluate and every branch would pass unconditionally (HOK-2884).
    const uncommittedEntries = includeWorkingTree
      ? collectUncommittedEntries(repoDir, stagedPaths, shellRunner)
      : collectStagedEntries(repoDir, stagedPaths, shellRunner);

    const ruleAdmittedPaths = admitCompanionPaths(
      [...new Set([
        ...stagedPaths,
        ...committedEntries.map((entry) => entry.path),
        ...uncommittedEntries.map((entry) => entry.path),
      ])],
      {
        changedPaths: [...new Set([
          ...taskPaths,
          ...stagedPaths,
          ...committedEntries.map((entry) => entry.path),
          ...uncommittedEntries.map((entry) => entry.path),
        ])],
        addedLines: collectAddedLines({
          repoDir,
          baseRef,
          headRef,
          includeWorkingTree,
          uncommittedEntries,
          shellRunner,
        }),
        allowlistEdits: collectAllowlistEdits({
          repoDir, baseRef, headRef, includeWorkingTree,
          paths: [...new Set([
            ...stagedPaths,
            ...committedEntries.map((entry) => entry.path),
            ...uncommittedEntries.map((entry) => entry.path),
          ])],
          stagedPaths: new Set(stagedPaths),
          shellRunner,
        }),
      },
    );
    const ruleAdmittedSet = new Set(ruleAdmittedPaths.map((entry) => entry.path));

    const isInScope = (path: string): boolean =>
      taskPathSet.has(path)
      || baselineSet.has(path)
      || ruleAdmittedSet.has(path)
      || scopeMatchers.some((matcher) => matcher(path));
    const companionCandidates = [
      ...new Set([...stagedPaths, ...uncommittedEntries.map((entry) => entry.path)]),
    ];
    const allowedCompanionPaths = findAllowedCompanionPaths(companionCandidates, isInScope);
    const companionSet = new Set(allowedCompanionPaths);

    // When the packet declares "Files to Modify" and no baseline artifact
    // overrides it, that declaration governs the committed diff. Falling back
    // to `committedScopeSet` (the git-derived task paths) would admit every
    // committed path by construction and make the declaration unenforceable —
    // the fail-open at the heart of HOK-2884. Companion and support-file
    // allowances still apply, and support-file derivation keeps using the
    // git-derived set so test/fixture companions are not over-blocked.
    const declaredGovernsCommitted = declaredScope.length > 0 && !baseline;

    // Wavemill's own task context is never product code and is never listed in
    // "Files to Modify", so a declared scope must not turn the task's packet,
    // baseline, or repo config into out-of-scope violations.
    const featureDirRel = featureDir
      ? relative(repoDir, featureDir).split(sep).join('/')
      : null;
    const isTaskContextPath = (path: string): boolean =>
      path.startsWith('.wavemill/')
      || path.startsWith('.wavemill-config.')
      || path === '.wavemill-config.json'
      || (featureDirRel !== null
        && featureDirRel !== ''
        && !featureDirRel.startsWith('..')
        && (path === featureDirRel || path.startsWith(`${featureDirRel}/`)));

    const requiredPathMatches = isRequiredPath;

    const allowedCommitted = (path: string): boolean =>
      requiredPathMatches(path)
      || (declaredGovernsCommitted ? false : committedScopeSet.has(path))
      || scopeMatchers.some((matcher) => matcher(path))
      || ruleAdmittedSet.has(path)
      || companionSet.has(path)
      || isTaskContextPath(path)
      || isSupportFile(path, committedScopeSet);
    const allowedUncommitted = (path: string): boolean =>
      requiredPathMatches(path)
      || allowedCommitted(path)
      || taskPathSet.has(path)
      || baselineSet.has(path);

    const stagedPathSet = new Set(stagedPaths);
    const outOfScope = new Map<string, NameStatusEntry & { observedIn: 'staged' | 'working-tree' | 'committed' }>();
    // Uncommitted entries first: a path that is both committed and re-staged
    // still has an index-level remedy, so the staged classification wins.
    for (const entry of uncommittedEntries) {
      if (!allowedUncommitted(entry.path)) {
        outOfScope.set(entry.path, {
          ...entry,
          observedIn: stagedPathSet.has(entry.path) ? 'staged' : 'working-tree',
        });
      }
    }
    for (const entry of committedEntries) {
      if (!outOfScope.has(entry.path) && !allowedCommitted(entry.path)) {
        outOfScope.set(entry.path, { ...entry, observedIn: 'committed' });
      }
    }

    for (const entry of [...outOfScope.values()].sort((a, b) => a.path.localeCompare(b.path))) {
      findings.push({
        severity: 'blocker',
        category: REVIEW_SCOPE_VIOLATION_CATEGORY,
        path: entry.path,
        status: entry.status,
        kind: 'violation',
        observedIn: entry.observedIn,
        message:
          `Unexpected review change outside task scope: ${entry.path} (${entry.status}, ${entry.observedIn}). ` +
          `Baseline source: ${baselineSource}.`,
        details: {
          baselineSource,
          declaredScope,
        },
      });
    }

    // CI workflow structural check (HOK-3456). Required paths are admitted by
    // the scope predicates above, but `.github/workflows/ci.yml` edits must
    // also pass a structural journey-matrix-only check. This runs after scope
    // resolution so an invalid ci.yml edit is still reported even when the
    // file already lives in the task baseline.
    if (baseRef) {
      const ciYmlEntry = [...uncommittedEntries, ...committedEntries]
        .find((entry) => entry.path === '.github/workflows/ci.yml');
      if (ciYmlEntry && !isAllowedCiYmlDiff(repoDir, baseRef, headRef, shellRunner)) {
        const observedIn: 'staged' | 'working-tree' | 'committed' =
          stagedPathSet.has('.github/workflows/ci.yml')
            ? 'staged'
            : (ciYmlEntry.observedIn ?? 'committed');
        findings.push({
          severity: 'blocker',
          category: REVIEW_SCOPE_VIOLATION_CATEGORY,
          kind: 'violation',
          observedIn,
          path: '.github/workflows/ci.yml',
          status: ciYmlEntry.status,
          message:
            'Unexpected review change outside task scope: .github/workflows/ci.yml ' +
            `(${ciYmlEntry.status}, ${observedIn}). ` +
            'ci.yml edits are only allowed when they add journey matrix entries, migrate the journey job to shards, or recalibrate the shard count.',
          details: { baselineSource },
        });
      }
    }

    if (baseRef) {
      findings.push(...collectDeletionBudgetFindings(
        repoDir,
        baseRef,
        headRef,
        committedScopeSet,
        shellRunner,
      ));
    }

    // ── Branch PR lookup (REQ-F5) — informational, never pass/fail ──
    // "No PR yet" is the normal pre-PR review state; it is surfaced as a
    // distinct outcome (exit 3 in the CLI), never folded into the blocking
    // path. The lookup result also supplies the acknowledgement text so gh is
    // consulted once.
    const prLookup = lookupBranchPr(repoDir, shellRunner);

    const crossPrReverts = baseRef
      ? collectCrossPrReverts({
        repoDir,
        baseRef,
        headRef,
        integrationRef,
        acknowledgementText: options.acknowledgementText ?? prLookup.acknowledgementText,
        maxRecentMerges: options.maxRecentMerges,
        shellRunner,
        findings,
      })
      : [];

    for (const revert of crossPrReverts) {
      findings.push({
        severity: 'blocker',
        category: 'cross-pr-revert',
        kind: 'violation' as const,
        observedIn: 'committed',
        message:
          `This branch appears to revert changes from PR #${revert.prNumber}` +
          `${revert.title ? ` (${revert.title})` : ''}. ` +
          `Acknowledge with "Reverts #${revert.prNumber}" only when intentional.`,
        details: {
          prNumber: revert.prNumber,
          files: revert.files,
          mergeCommit: revert.mergeCommit,
        },
      });
    }

    const outOfScopePaths = [...outOfScope.keys()].sort();
    const blockers = findings.filter((finding) => finding.severity === 'blocker');
    const failed = blockers.length > 0;

    return {
      ok: !failed,
      status: failed ? 'fail' : 'pass',
      baselinePaths,
      declaredScope,
      baselineSource,
      baselineIsArtifact: baseline !== null,
      featureDir,
      integrationRef,
      mergeBase,
      taskPaths,
      stagedPaths,
      allowedCompanionPaths,
      ruleAdmittedPaths,
      outOfScopePaths,
      findings,
      crossPrReverts,
      prLookup: prLookup.lookup,
      prNumber: prLookup.prNumber,
      message: failed
        ? selectFailureRemedyMessage(blockers)
        : 'Review scope guard passed: every changed path is in task scope or an allowed companion.',
    };
  } catch (error) {
    const toolError = error instanceof ReviewScopeGuardToolFailure
      ? error.toolError
      : {
        commandClass: 'internal',
        command: 'review-scope-guard',
        stderr: error instanceof Error ? error.message : String(error),
      };
    return {
      ok: false,
      status: 'error',
      baselinePaths: [],
      declaredScope: [],
      baselineSource: 'unresolved',
      baselineIsArtifact: false,
      featureDir: null,
      integrationRef,
      mergeBase: null,
      taskPaths: [],
      stagedPaths: [],
      allowedCompanionPaths: [],
      ruleAdmittedPaths: [],
      outOfScopePaths: [],
      findings: [],
      crossPrReverts: [],
      prLookup: 'unavailable',
      prNumber: null,
      message: REVIEW_SCOPE_GUARD_UNVERIFIED_MESSAGE,
      toolError,
    };
  }
}

/**
 * Pick the remediation sentence(s) matching where the blocking findings were
 * actually observed (REQ-F3, HOK-2913). "Unstage" is only ever instructed when
 * a staged/working-tree violation exists; violations that live in committed
 * history get an action that is possible on a clean index.
 */
function selectFailureRemedyMessage(blockers: ReviewScopeGuardFinding[]): string {
  const hasIndexBlocker = blockers.some(
    (finding) => finding.observedIn === 'staged' || finding.observedIn === 'working-tree',
  );
  const hasCommittedBlocker = blockers.some(
    (finding) => finding.observedIn !== 'staged' && finding.observedIn !== 'working-tree',
  );
  const parts = [
    hasIndexBlocker ? REVIEW_SCOPE_GUARD_NO_COMMIT_MESSAGE : null,
    hasCommittedBlocker ? REVIEW_SCOPE_GUARD_COMMITTED_REMEDY_MESSAGE : null,
  ].filter((part): part is string => part !== null);
  return parts.length > 0 ? parts.join(' ') : REVIEW_SCOPE_GUARD_NO_COMMIT_MESSAGE;
}

interface BranchPrLookup {
  lookup: 'found' | 'none' | 'unavailable';
  prNumber: number | null;
  /** PR title + body for revert acknowledgements; undefined when no PR resolved. */
  acknowledgementText?: string;
}

/**
 * Look up the PR for the current branch once. gh's stderr is folded into the
 * captured output so "no pull requests found" is classified instead of
 * leaking into the guard's report as if it were a finding (HOK-2913).
 */
function lookupBranchPr(repoDir: string, shellRunner: ShellRunner): BranchPrLookup {
  try {
    const output = String(shellRunner(
      'gh pr view --json number,title,body 2>&1',
      { cwd: repoDir, encoding: 'utf-8' },
    ));
    const parsed = parseGhJsonOutput(output) as { number?: unknown; title?: unknown; body?: unknown };
    if (typeof parsed.number !== 'number') {
      return { lookup: 'unavailable', prNumber: null };
    }
    const title = typeof parsed.title === 'string' ? parsed.title : '';
    const body = typeof parsed.body === 'string' ? parsed.body : '';
    return { lookup: 'found', prNumber: parsed.number, acknowledgementText: `${title}\n${body}` };
  } catch (error) {
    const execError = error as { stdout?: unknown; stderr?: unknown; message?: string };
    const text = [execError.stdout, execError.stderr, execError.message]
      .map((chunk) => (chunk instanceof Buffer ? chunk.toString('utf-8') : typeof chunk === 'string' ? chunk : ''))
      .join('\n');
    if (/no pull requests found/i.test(text)) {
      return { lookup: 'none', prNumber: null };
    }
    return { lookup: 'unavailable', prNumber: null };
  }
}

/**
 * Resolve the integration ref used for merge-base derivation.
 *
 * Precedence: explicit option → configured `integration.integrationBranch`
 * (or `mill.baseBranch`) → the repository's default base ref when no wavemill
 * config file exists at all. When a config file explicitly names an
 * integration branch, a missing local ref is an honest tool error rather than
 * a silent fallback to `main`.
 */
/**
 * Report whether `ref` names a commit reachable in this repository, checking
 * the bare name and its `origin/` counterpart. Used to reject a configured
 * default-branch name that does not exist in the checkout at hand.
 */
function refExists(repoDir: string, ref: string): boolean {
  for (const candidate of [ref, `origin/${ref}`]) {
    try {
      reviewScopeGuardDeps.execShellCommand(
        `git rev-parse --verify --quiet ${candidate}^{commit}`,
        { cwd: repoDir, encoding: 'utf-8' },
      );
      return true;
    } catch {
      // Try the next candidate.
    }
  }
  return false;
}

function resolveIntegrationRef(repoDir: string, explicitIntegrationRef: string | undefined): string {
  if (explicitIntegrationRef?.trim()) {
    return explicitIntegrationRef.trim();
  }

  const rawConfig = loadWavemillConfig(repoDir);
  const integrationConfig = getIntegrationConfig(repoDir);
  const hasLocalConfigFile = existsSync(join(repoDir, '.wavemill-config.json'))
    || existsSync(join(repoDir, '.wavemill-config.local.json'));

  if (
    integrationConfig.integrationBranch === INTEGRATION_DEFAULTS.integrationBranch
    && !rawConfig.integration?.integrationBranch
    && !hasLocalConfigFile
  ) {
    // `resolveDefaultBaseRef` can fall back to `init.defaultBranch` (commonly
    // "main"), which is a *name*, not a guarantee that the ref exists here.
    // Handing an unresolvable ref to merge-base turns every downstream check
    // into an infrastructure error, so only take it if it actually resolves.
    const probed = resolveDefaultBaseRef(repoDir);
    if (probed && refExists(repoDir, probed)) {
      return probed;
    }
    return integrationConfig.integrationBranch;
  }

  return integrationConfig.integrationBranch;
}

interface ResolvedBaselineBase {
  sinceCommit: string;
  provenance: ReviewScopeBaselineProvenance;
  baseRef?: string;
}

function validateSinceCommit(input: {
  repoDir: string;
  sinceCommit: string;
  headRef: string;
  source: 'launch-base' | 'explicit';
  shellRunner: ShellRunner;
}): ResolvedBaselineBase {
  const label = input.source === 'launch-base' ? 'recorded launch base' : 'explicit since commit';
  const sinceCommit = input.sinceCommit.trim();
  if (!commitExists(input.repoDir, sinceCommit, input.shellRunner)) {
    throw new Error(
      `review-scope baseline: ${label} ${sinceCommit} could not be resolved as a commit; refusing to widen scope`,
    );
  }
  if (!isAncestor(input.repoDir, sinceCommit, input.headRef, input.shellRunner)) {
    throw new Error(
      `review-scope baseline: ${label} ${sinceCommit} is not an ancestor of ${input.headRef}; refusing to widen scope`,
    );
  }
  return {
    sinceCommit,
    provenance: input.source === 'launch-base' ? 'launch-base' : 'explicit-since-commit',
    baseRef: sinceCommit,
  };
}

function resolveBaselineBase(input: {
  repoDir: string;
  sinceCommit?: string;
  sinceCommitSource?: 'launch-base' | 'explicit';
  headRef: string;
  integrationRef?: string;
  shellRunner: ShellRunner;
}): ResolvedBaselineBase {
  const sinceCommit = input.sinceCommit?.trim();
  if (sinceCommit) {
    return validateSinceCommit({
      repoDir: input.repoDir,
      sinceCommit,
      headRef: input.headRef,
      source: input.sinceCommitSource ?? 'explicit',
      shellRunner: input.shellRunner,
    });
  }

  const resolvedRef = resolveIntegrationBaseRef(input.repoDir, input.integrationRef, input.shellRunner);
  const mergeBase = runGitChecked(
    input.shellRunner,
    input.repoDir,
    `git merge-base ${escapeShellArg(resolvedRef.ref)} ${escapeShellArg(input.headRef)}`,
    'git-merge-base',
  ).trim();
  if (!mergeBase) {
    throw new Error(`git merge-base returned an empty base for ${resolvedRef.ref} and ${input.headRef}`);
  }
  return {
    sinceCommit: mergeBase,
    provenance: resolvedRef.kind === 'remote' ? 'remote-merge-base' : 'local-merge-base-fallback',
    baseRef: resolvedRef.ref,
  };
}

function resolveIntegrationBaseRef(
  repoDir: string,
  explicitIntegrationRef: string | undefined,
  shellRunner: ShellRunner,
): { ref: string; kind: 'remote' | 'local' } {
  const integrationRef = resolveIntegrationRef(repoDir, explicitIntegrationRef);
  if (isRemoteIntegrationRef(integrationRef)) {
    return { ref: integrationRef, kind: 'remote' };
  }

  const remoteRef = `origin/${stripLocalBranchPrefix(integrationRef)}`;
  bestEffortFetch(repoDir, stripLocalBranchPrefix(integrationRef), shellRunner);
  if (commitExists(repoDir, remoteRef, shellRunner)) {
    return { ref: remoteRef, kind: 'remote' };
  }

  return { ref: integrationRef, kind: 'local' };
}

/**
 * Baseline provenances whose base is "where the branch left the integration
 * line" and therefore goes stale when the branch merges its base. An explicit
 * since-commit (and a legacy artifact without provenance) is an operator
 * choice and is never advanced.
 */
const ADVANCEABLE_PROVENANCES: ReadonlySet<ReviewScopeBaselineProvenance> = new Set([
  'launch-base',
  'remote-merge-base',
  'local-merge-base-fallback',
]);

interface AdvancedLaunchBase {
  sinceCommit: string;
  paths: string[];
  source: string;
}

/**
 * Advance a merge-base-derived baseline (typically `launch-base`) past a base
 * merge (HOK-3119).
 *
 * A launch SHA stays an ancestor of HEAD after the branch merges its base, so
 * `merge-base(sinceCommit, HEAD)` cannot move it and every file inherited with
 * the base merge would read as out of scope. When the live merge-base against
 * the *remote* integration ref is a strict descendant of the recorded launch
 * base (and an ancestor of HEAD), it becomes the effective base.
 *
 * HOK-3037 protections hold: a local integration ref never advances the base,
 * the base never moves backwards, and the recorded path set is only narrowed
 * to what still differs from the advanced base — review-fix commits cannot
 * widen it.
 *
 * @returns The advanced base, or null when the recorded baseline stands.
 */
function advanceLaunchBaseBaseline(input: {
  repoDir: string;
  baseline: ReviewScopeBaseline;
  mergeBase: string | null;
  integrationKind: 'remote' | 'local' | null;
  headRef: string;
  shellRunner: ShellRunner;
}): AdvancedLaunchBase | null {
  const { repoDir, baseline, mergeBase, headRef, shellRunner } = input;
  if (
    !baseline.provenance
    || !ADVANCEABLE_PROVENANCES.has(baseline.provenance)
    || input.integrationKind !== 'remote'
    || !mergeBase
  ) {
    return null;
  }
  const launchSha = resolveCommitSha(repoDir, baseline.sinceCommit, shellRunner);
  const mergeBaseSha = resolveCommitSha(repoDir, mergeBase, shellRunner);
  if (!launchSha || !mergeBaseSha || launchSha === mergeBaseSha) {
    return null;
  }
  if (
    !isAncestor(repoDir, launchSha, mergeBaseSha, shellRunner)
    || !isAncestor(repoDir, mergeBaseSha, headRef, shellRunner)
  ) {
    return null;
  }
  const livePaths = new Set(collectNameOnly(repoDir, mergeBaseSha, headRef, shellRunner));
  return {
    sinceCommit: mergeBaseSha,
    paths: baseline.paths.filter((path) => livePaths.has(path)),
    source: `${baseline.provenance} ${launchSha.slice(0, 8)} advanced to remote merge-base ${mergeBaseSha.slice(0, 8)}`,
  };
}

function isRemoteIntegrationRef(ref: string): boolean {
  return ref.startsWith('origin/') || ref.startsWith('refs/remotes/origin/');
}

function stripLocalBranchPrefix(ref: string): string {
  return ref.replace(/^refs\/heads\//, '').replace(/^origin\//, '').replace(/^refs\/remotes\/origin\//, '');
}

function commitExists(repoDir: string, ref: string, shellRunner: ShellRunner): boolean {
  try {
    runGit(shellRunner, repoDir, `git rev-parse --verify --quiet ${escapeShellArg(`${ref}^{commit}`)}`);
    return true;
  } catch {
    return false;
  }
}

function resolveCommitSha(repoDir: string, ref: string, shellRunner: ShellRunner): string | null {
  try {
    return runGit(shellRunner, repoDir, `git rev-parse --verify --quiet ${escapeShellArg(`${ref}^{commit}`)}`).trim() || null;
  } catch {
    return null;
  }
}

function isAncestor(repoDir: string, ancestor: string, descendant: string, shellRunner: ShellRunner): boolean {
  try {
    runGit(shellRunner, repoDir, `git merge-base --is-ancestor ${escapeShellArg(ancestor)} ${escapeShellArg(descendant)}`);
    return true;
  } catch {
    return false;
  }
}

function bestEffortFetch(repoDir: string, branch: string, shellRunner: ShellRunner): boolean {
  const trimmedBranch = branch.trim();
  if (!trimmedBranch || trimmedBranch.includes('..') || trimmedBranch.startsWith('-')) {
    return false;
  }
  try {
    runGit(
      shellRunner,
      repoDir,
      `if command -v timeout >/dev/null 2>&1; then timeout 10s git fetch --quiet origin ${escapeShellArg(trimmedBranch)} 2>/dev/null; else false; fi`,
    );
    return true;
  } catch {
    return false;
  }
}


/**
 * Resolve the feature directory owning the current task.
 *
 * Resolution order:
 * 1. `explicit` — returned as-is (resolved to an absolute path) with no
 *    existence check, preserving the historical semantics for callers that
 *    already know the directory.
 * 2. Branch-name derivation: `task|feature|bugfix|bug/<slug>` mapped to
 *    `features/<slug>` then `bugs/<slug>` under `repoDir`.
 *
 * Every derived candidate must exist on disk.
 *
 * @returns Absolute path to the feature directory, or null when none resolves.
 */
export function resolveTaskFeatureDir(
  repoDir: string,
  explicit?: string,
  shellRunner: ShellRunner = reviewScopeGuardDeps.execShellCommand,
): string | null {
  const resolvedRepoDir = resolve(repoDir);
  if (explicit) {
    return resolve(explicit);
  }

  let branch = '';
  try {
    branch = runGit(shellRunner, resolvedRepoDir, 'git rev-parse --abbrev-ref HEAD').trim();
  } catch {
    return null;
  }
  const match = branch.match(/^(?:task|feature|bugfix|bug)\/(.+)$/);
  if (!match) {
    return null;
  }

  for (const root of ['features', 'bugs']) {
    const candidate = join(resolvedRepoDir, root, match[1]);
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

/**
 * Whether `repoDir` looks like a wavemill-managed task workspace: it has a
 * `features/` or `bugs/` root. Callers use this to distinguish "scope-less
 * repo, degrade gracefully" from "task workspace where an unresolvable feature
 * directory is a configuration error".
 */
export function hasTaskWorkspaceRoots(repoDir: string): boolean {
  const resolvedRepoDir = resolve(repoDir);
  return ['features', 'bugs'].some((root) => existsSync(join(resolvedRepoDir, root)));
}

function resolveFeatureDir(repoDir: string, explicit: string | undefined, shellRunner: ShellRunner): string | null {
  if (explicit) {
    return resolve(explicit);
  }

  let branch = '';
  try {
    branch = runGit(shellRunner, repoDir, 'git rev-parse --abbrev-ref HEAD').trim();
  } catch {
    return null;
  }
  const match = branch.match(/^(?:task|feature|bugfix|bug)\/(.+)$/);
  if (!match) {
    return null;
  }

  for (const root of ['features', 'bugs']) {
    const candidate = join(repoDir, root, match[1]);
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

function loadDeclaredScope(featureDir: string, findings: ReviewScopeGuardFinding[]): string[] {
  try {
    const { contract } = reviewScopeGuardDeps.buildTaskContract({ featureDir });
    return normalizeScopeEntries(contract.fields.allowedPaths);
  } catch (error) {
    // Declared scope is a best-effort narrowing signal; failing to parse it
    // must not fail the guard now that git-derived scope always evaluates.
    findings.push({
      severity: 'warning',
      category: 'review-scope',
      kind: 'error',
      message: `Unable to build task contract for review scope: ${(error as Error).message}`,
    });
    return [];
  }
}

function normalizeScopeEntries(field: TaskContractField<string[]>): string[] {
  if (!field.present || !field.value) {
    return [];
  }

  const entries: string[] = [];
  for (const item of field.value) {
    const candidates = extractPathCandidates(item);
    entries.push(...(candidates.length > 0 ? candidates : [item.trim()]));
  }

  return [...new Set(entries.map(normalizeRepoPath).filter(Boolean))].sort();
}

function extractPathCandidates(text: string): string[] {
  const candidates: string[] = [];
  for (const match of text.matchAll(/`([^`]+)`/g)) {
    candidates.push(...splitPathList(match[1]));
  }
  if (candidates.length > 0) {
    return candidates;
  }
  return splitPathList(text).filter((part) => /[/.]|[*]/.test(part));
}

function splitPathList(text: string): string[] {
  return text
    .split(/(?:,|\s+and\s+|\s+or\s+)/i)
    .map((part) => part.trim())
    .map((part) => part.replace(/\s+\(.+\)$/u, '').replace(/[:.;]$/u, ''))
    .filter(Boolean);
}

function loadOrCreateBaseline(input: {
  repoDir: string;
  featureDir: string;
  sinceCommit?: string;
  sinceCommitSource?: 'launch-base' | 'explicit';
  provenance?: ReviewScopeBaselineProvenance;
  baseRef?: string;
  headRef: string;
  writeBaseline: boolean;
  shellRunner: ShellRunner;
}): ReviewScopeBaseline | null {
  const baselinePath = join(input.featureDir, BASELINE_FILE);
  const existing = readBaseline(baselinePath);
  if (existing) {
    return existing;
  }

  if (!input.sinceCommit) {
    return null;
  }

  const resolvedBase = input.provenance
    ? {
      sinceCommit: input.sinceCommit,
      provenance: input.provenance,
      baseRef: input.baseRef,
    }
    : validateSinceCommit({
      repoDir: input.repoDir,
      sinceCommit: input.sinceCommit,
      headRef: input.headRef,
      source: input.sinceCommitSource ?? 'explicit',
      shellRunner: input.shellRunner,
    });
  const paths = collectNameOnly(input.repoDir, resolvedBase.sinceCommit, input.headRef, input.shellRunner);
  const baseline: ReviewScopeBaseline = {
    version: 1,
    createdAt: new Date().toISOString(),
    source: `git diff --name-only ${resolvedBase.sinceCommit} ${input.headRef}`,
    sinceCommit: resolvedBase.sinceCommit,
    headRef: input.headRef,
    paths,
    provenance: resolvedBase.provenance,
    baseRef: resolvedBase.baseRef,
  };

  if (input.writeBaseline) {
    mkdirSync(dirname(baselinePath), { recursive: true });
    writeFileSync(baselinePath, `${JSON.stringify(baseline, null, 2)}\n`, 'utf-8');
  }

  return baseline;
}

export interface EnsureReviewScopeBaselineResult {
  /** False when a valid baseline artifact already existed and was kept as-is. */
  created: boolean;
  /**
   * True when `refresh` advanced an existing baseline past a base
   * merge; the replaced artifact was appended to the history file.
   */
  refreshed: boolean;
  baselinePath: string;
  baseline: ReviewScopeBaseline;
}

/**
 * Materialize the review-scope baseline artifact at the coding→review handoff
 * (REQ-F2, HOK-2913).
 *
 * Create-if-absent: an existing valid baseline is never regenerated, so
 * review-fix commits made after the handoff cannot widen the recorded scope.
 * When no `sinceCommit` is supplied, the task's start point is derived as the
 * merge base against the integration ref — at handoff time the branch diff is
 * exactly the committed coding deliverable.
 *
 * With `refresh` (HOK-3119), an existing merge-base-derived baseline is rewritten
 * with the same advancement rule the guard applies on read — for callers that
 * have just merged the base into the task branch. The replaced artifact is
 * appended to `.review-scope-baseline.history.jsonl`.
 *
 * @throws Error when the base SHA cannot be derived or the artifact cannot be
 * written; callers degrade to the guard's merge-base fallback with a warning.
 */
export function ensureReviewScopeBaseline(options: {
  repoDir: string;
  featureDir: string;
  sinceCommit?: string;
  sinceCommitSource?: 'launch-base' | 'explicit';
  headRef?: string;
  integrationRef?: string;
  refresh?: boolean;
  shellRunner?: ShellRunner;
}): EnsureReviewScopeBaselineResult {
  const repoDir = resolve(options.repoDir);
  const featureDir = resolve(options.featureDir);
  const shellRunner = options.shellRunner ?? reviewScopeGuardDeps.execShellCommand;
  const headRef = options.headRef ?? 'HEAD';
  const baselinePath = join(featureDir, BASELINE_FILE);

  const existing = readBaseline(baselinePath);
  if (existing) {
    const refreshed = options.refresh
      ? refreshLaunchBaseBaseline({
        repoDir,
        baselinePath,
        existing,
        headRef,
        integrationRef: options.integrationRef,
        shellRunner,
      })
      : null;
    return refreshed
      ? { created: false, refreshed: true, baselinePath, baseline: refreshed }
      : { created: false, refreshed: false, baselinePath, baseline: existing };
  }

  const resolvedBase = resolveBaselineBase({
    repoDir,
    sinceCommit: options.sinceCommit,
    sinceCommitSource: options.sinceCommitSource,
    headRef,
    integrationRef: options.integrationRef,
    shellRunner,
  });

  const baseline = loadOrCreateBaseline({
    repoDir,
    featureDir,
    sinceCommit: resolvedBase.sinceCommit,
    provenance: resolvedBase.provenance,
    baseRef: resolvedBase.baseRef,
    headRef,
    writeBaseline: true,
    shellRunner,
  });
  if (!baseline) {
    throw new Error(`failed to materialize review-scope baseline at ${baselinePath}`);
  }
  return { created: true, refreshed: false, baselinePath, baseline };
}

function refreshLaunchBaseBaseline(input: {
  repoDir: string;
  baselinePath: string;
  existing: ReviewScopeBaseline;
  headRef: string;
  integrationRef?: string;
  shellRunner: ShellRunner;
}): ReviewScopeBaseline | null {
  const { repoDir, existing, headRef, shellRunner } = input;
  if (!existing.provenance || !ADVANCEABLE_PROVENANCES.has(existing.provenance)) {
    return null;
  }
  const resolvedRef = resolveIntegrationBaseRef(repoDir, input.integrationRef, shellRunner);
  const mergeBase = runGitChecked(
    shellRunner,
    repoDir,
    `git merge-base ${escapeShellArg(resolvedRef.ref)} ${escapeShellArg(headRef)}`,
    'git-merge-base',
  ).trim();
  const advanced = advanceLaunchBaseBaseline({
    repoDir,
    baseline: existing,
    mergeBase: mergeBase || null,
    integrationKind: resolvedRef.kind,
    headRef,
    shellRunner,
  });
  if (!advanced) {
    return null;
  }

  const baseline: ReviewScopeBaseline = {
    version: 1,
    createdAt: new Date().toISOString(),
    source: advanced.source,
    sinceCommit: advanced.sinceCommit,
    headRef,
    paths: advanced.paths,
    provenance: 'remote-merge-base',
    baseRef: resolvedRef.ref,
  };
  appendBaselineHistory(input.baselinePath, { replacedAt: baseline.createdAt, baseline: existing });
  writeFileSync(input.baselinePath, `${JSON.stringify(baseline, null, 2)}\n`, 'utf-8');
  return baseline;
}

export function readBaseline(path: string): ReviewScopeBaseline | null {
  try {
    if (!existsSync(path)) {
      return null;
    }
    const parsed = JSON.parse(readFileSync(path, 'utf-8')) as Partial<ReviewScopeBaseline>;
    if (parsed.version !== 1 || !Array.isArray(parsed.paths) || typeof parsed.sinceCommit !== 'string') {
      return null;
    }
    return {
      version: 1,
      createdAt: typeof parsed.createdAt === 'string' ? parsed.createdAt : '',
      source: typeof parsed.source === 'string' ? parsed.source : BASELINE_FILE,
      sinceCommit: parsed.sinceCommit,
      headRef: typeof parsed.headRef === 'string' ? parsed.headRef : 'HEAD',
      paths: [...new Set(parsed.paths.map(normalizeRepoPath).filter(Boolean))].sort(),
      provenance: isReviewScopeBaselineProvenance(parsed.provenance) ? parsed.provenance : undefined,
      baseRef: typeof parsed.baseRef === 'string' ? parsed.baseRef : undefined,
    };
  } catch {
    return null;
  }
}

function isReviewScopeBaselineProvenance(value: unknown): value is ReviewScopeBaselineProvenance {
  return value === 'launch-base'
    || value === 'remote-merge-base'
    || value === 'local-merge-base-fallback'
    || value === 'explicit-since-commit';
}

function collectNameOnly(
  repoDir: string,
  baseRef: string,
  headRef: string,
  shellRunner: ShellRunner,
): string[] {
  return runGitChecked(
    shellRunner,
    repoDir,
    `git diff --name-only ${escapeShellArg(baseRef)} ${escapeShellArg(headRef)}`,
    'git-diff-baseline',
  )
    .split(/\r?\n/)
    .map(normalizeRepoPath)
    .filter(Boolean)
    .sort();
}

function collectCommittedEntries(
  repoDir: string,
  baseRef: string,
  headRef: string,
  shellRunner: ShellRunner,
): NameStatusEntry[] {
  const output = runGitChecked(
    shellRunner,
    repoDir,
    `git diff --name-status ${escapeShellArg(baseRef)} ${escapeShellArg(headRef)}`,
    'git-diff-committed',
  );
  return parseNameStatusOutput(output);
}

/**
 * Collect only what is staged. This is the enforcement surface for callers
 * that do not opt into the working tree: without a baseline the committed
 * check passes by construction, so the staged index is the sole place an
 * out-of-scope review edit can still be caught. Untracked files are
 * deliberately excluded — task packets and verification artifacts live
 * untracked in the repo and are not review edits.
 */
function collectStagedEntries(
  repoDir: string,
  stagedPaths: string[],
  shellRunner: ShellRunner,
): NameStatusEntry[] {
  const entries = new Map<string, NameStatusEntry>();

  const stagedOutput = runGitChecked(shellRunner, repoDir, 'git diff --name-status --cached', 'git-diff-staged');
  for (const entry of parseNameStatusOutput(stagedOutput)) {
    entries.set(entry.path, entry);
  }
  // The strict NUL-delimited staged collection is authoritative; make sure
  // every staged path is evaluated even if the name-status parse missed one.
  for (const path of stagedPaths) {
    if (!entries.has(path)) {
      entries.set(path, { status: 'M', path });
    }
  }

  return [...entries.values()];
}

function collectUncommittedEntries(
  repoDir: string,
  stagedPaths: string[],
  shellRunner: ShellRunner,
): NameStatusEntry[] {
  const entries = new Map<string, NameStatusEntry>();
  for (const entry of collectStagedEntries(repoDir, stagedPaths, shellRunner)) {
    entries.set(entry.path, entry);
  }

  const worktreeOutput = runGitChecked(shellRunner, repoDir, 'git diff --name-status', 'git-diff-worktree');
  for (const entry of parseNameStatusOutput(worktreeOutput)) {
    if (!entries.has(entry.path)) {
      entries.set(entry.path, entry);
    }
  }

  const untrackedOutput = runGitChecked(
    shellRunner,
    repoDir,
    'git ls-files --others --exclude-standard',
    'git-ls-untracked',
  );
  for (const path of untrackedOutput.split(/\r?\n/)) {
    const normalized = normalizeRepoPath(path);
    if (normalized && !entries.has(normalized)) {
      entries.set(normalized, { status: 'A', path: normalized });
    }
  }

  return [...entries.values()].sort((a, b) => a.path.localeCompare(b.path));
}

/**
 * Added lines for the companion rules: the committed range, the index and,
 * when the working tree is evaluated, unstaged edits and untracked files.
 * Best-effort — a failed read only means no rule fires, never a pass.
 */
function collectAddedLines(input: {
  repoDir: string;
  baseRef: string | null;
  headRef: string;
  includeWorkingTree: boolean;
  uncommittedEntries: NameStatusEntry[];
  shellRunner: ShellRunner;
}): Map<string, string[]> {
  const { repoDir, baseRef, headRef, shellRunner } = input;
  const diff = (command: string): Map<string, string[]> => {
    try {
      return parseAddedLines(runGit(shellRunner, repoDir, command));
    } catch {
      return new Map();
    }
  };
  const maps: Map<string, string[]>[] = [diff('git diff -U0 --no-color --no-ext-diff --cached')];
  if (baseRef) {
    maps.push(diff(`git diff -U0 --no-color --no-ext-diff ${escapeShellArg(baseRef)} ${escapeShellArg(headRef)}`));
  }
  if (input.includeWorkingTree) {
    maps.push(diff('git diff -U0 --no-color --no-ext-diff'));
    const untracked = new Map<string, string[]>();
    for (const entry of input.uncommittedEntries) {
      const absolute = join(repoDir, entry.path);
      if (entry.status !== 'A' || maps.some((map) => map.has(entry.path)) || !existsSync(absolute)) continue;
      try {
        untracked.set(entry.path, readFileSync(absolute, 'utf-8').split('\n'));
      } catch {
        // unreadable (directory, permissions): no trigger from this file
      }
    }
    maps.push(untracked);
  }
  return mergeAddedLines(...maps);
}

function collectAllowlistEdits(input: {
  repoDir: string;
  baseRef: string | null;
  headRef: string;
  includeWorkingTree: boolean;
  paths: readonly string[];
  stagedPaths: ReadonlySet<string>;
  shellRunner: ShellRunner;
}): Map<string, ReturnType<typeof classifyAllowlistEdit>> {
  const edits = new Map<string, ReturnType<typeof classifyAllowlistEdit>>();
  for (const path of input.paths) {
    if (!isGuardAllowlistPath(path)) continue;
    let baseText = '';
    let headText = '';
    try {
      if (input.baseRef) baseText = runGit(input.shellRunner, input.repoDir, `git show ${escapeShellArg(`${input.baseRef}:${path}`)}`);
    } catch { /* absent in base */ }
    try {
      if (input.includeWorkingTree) {
        // The working tree is authoritative: an unstaged `rm` must read as
        // deleted, not fall back to the index's stale pre-deletion blob.
        if (existsSync(join(input.repoDir, path))) {
          headText = readFileSync(join(input.repoDir, path), 'utf-8');
        }
      } else if (input.stagedPaths.has(path)) {
        headText = runGit(input.shellRunner, input.repoDir, `git show ${escapeShellArg(`:${path}`)}`);
      } else {
        headText = runGit(input.shellRunner, input.repoDir, `git show ${escapeShellArg(`${input.headRef}:${path}`)}`);
      }
    } catch { /* deleted or absent in head */ }
    const classified = classifyAllowlistEdit(baseText, headText);
    if (classified.length) edits.set(path, classified);
  }
  return edits;
}

function collectDeletionBudgetFindings(
  repoDir: string,
  baseRef: string,
  headRef: string,
  scopeSet: ReadonlySet<string>,
  shellRunner: ShellRunner,
): ReviewScopeGuardFinding[] {
  const entries = parseNumstatOutput(runGitChecked(
    shellRunner,
    repoDir,
    `git diff --numstat ${escapeShellArg(baseRef)} ${escapeShellArg(headRef)}`,
    'git-diff-numstat',
  ));

  return entries
    .filter((entry) => !scopeSet.has(entry.path) || isRequiredPath(entry.path))
    .filter((entry) => entry.deletions >= DEFAULT_DELETION_FLOOR)
    .filter((entry) => entry.deletions > Math.max(DEFAULT_DELETION_FLOOR, entry.additions * DEFAULT_DELETION_RATIO))
    .map((entry) => ({
      severity: 'blocker' as const,
      category: 'deletion-budget' as const,
      kind: 'violation' as const,
      observedIn: 'committed' as const,
      path: entry.path,
      message:
        `Deletion budget exceeded outside task baseline: ${entry.path} ` +
        `(+${entry.additions}/-${entry.deletions}).`,
      details: {
        additions: entry.additions,
        deletions: entry.deletions,
        ratio: DEFAULT_DELETION_RATIO,
      },
    }));
}

function collectCrossPrReverts(input: {
  repoDir: string;
  baseRef: string;
  headRef: string;
  integrationRef: string;
  acknowledgementText?: string;
  maxRecentMerges?: number;
  shellRunner: ShellRunner;
  findings: ReviewScopeGuardFinding[];
}): CrossPrRevertFinding[] {
  const reviewMergeConfig = getReviewMergeConfig(input.repoDir);
  if (!reviewMergeConfig.crossPrRevertCheck.enabled) {
    return [];
  }

  try {
    const { findings: reverts } = reviewScopeGuardDeps.detectCrossPrReverts({
      repoDir: input.repoDir,
      baseRef: input.baseRef,
      headRef: input.headRef,
      integrationRef: input.integrationRef,
      maxRecentMerges: input.maxRecentMerges ?? reviewMergeConfig.crossPrRevertCheck.maxRecentMerges,
      shellRunner: input.shellRunner,
    });
    const acknowledgements = parseRevertAcknowledgements(input.acknowledgementText ?? loadAcknowledgementText(input.repoDir, input.shellRunner));
    const unacknowledged = filterUnacknowledgedReverts(reverts, acknowledgements);
    return filterRevertsAlreadyOnIntegration(
      unacknowledged,
      input.repoDir,
      input.integrationRef,
      input.headRef,
      input.shellRunner,
    );
  } catch (error) {
    input.findings.push({
      severity: 'blocker',
      category: 'cross-pr-revert',
      kind: 'violation' as const,
      message:
        `Unable to prove the branch does not revert recent integration work: ${(error as Error).message}`,
    });
    return [];
  }
}

/**
 * Drop revert findings the branch did not introduce: when HEAD's blob for a
 * flagged path matches the integration tip's blob, the "revert" already
 * lives in the integration branch's own history (e.g. integration itself
 * reverted the PR), so merging this branch cannot regress that path. Without
 * this filter, every branch that is simply up to date with integration is
 * flagged for any PR that integration later reverted.
 */
function filterRevertsAlreadyOnIntegration(
  reverts: CrossPrRevertFinding[],
  repoDir: string,
  integrationRef: string,
  headRef: string,
  shellRunner: ShellRunner,
): CrossPrRevertFinding[] {
  return reverts
    .map((revert) => ({
      ...revert,
      files: revert.files.filter((file) =>
        blobIdAtRef(repoDir, integrationRef, file.path, shellRunner)
        !== blobIdAtRef(repoDir, headRef, file.path, shellRunner)),
    }))
    .filter((revert) => revert.files.length > 0);
}

function blobIdAtRef(
  repoDir: string,
  ref: string,
  path: string,
  shellRunner: ShellRunner,
): string | null {
  try {
    const blob = runGit(
      shellRunner,
      repoDir,
      `git rev-parse --verify --quiet ${escapeShellArg(`${ref}:${path}`)}`,
    ).trim();
    return blob || null;
  } catch {
    return null;
  }
}

/**
 * Fallback acknowledgement source when no PR body is available (the PR lookup
 * already supplies title+body when a PR exists): recent commit messages.
 */
function loadAcknowledgementText(repoDir: string, shellRunner: ShellRunner): string {
  try {
    return String(shellRunner(
      'git log --format=%B -n 20 HEAD',
      { cwd: repoDir, encoding: 'utf-8' },
    ));
  } catch {
    return '';
  }
}

function buildScopeMatchers(entries: string[]): Array<(path: string) => boolean> {
  return entries.map((entry) => {
    if (entry.includes('*')) {
      const re = new RegExp(`^${entry.split('*').map(escapeRegex).join('.*')}$`);
      return (path: string) => re.test(path);
    }
    if (entry.endsWith('/')) {
      return (path: string) => path.startsWith(entry);
    }
    return (path: string) => path === entry || path.startsWith(`${entry}/`);
  });
}

/**
 * Compute the companion allowlist for a candidate change set.
 *
 * A `foo.test.ts` / `foo.spec.ts` file is a companion iff its source file
 * (`foo.ts`) is in scope. Test-registration runner files are no longer
 * handled here: they are required files under `REQUIRED_PATHS` and are
 * admitted outright (HOK-3456).
 */
function findAllowedCompanionPaths(
  candidatePaths: string[],
  isInScope: (path: string) => boolean,
): string[] {
  const companionPaths = new Set<string>();

  for (const candidatePath of candidatePaths) {
    if (isTestCompanionForScopedSource(candidatePath, isInScope)) {
      companionPaths.add(candidatePath);
    }
  }

  return [...companionPaths].sort();
}

function isTestCompanionForScopedSource(
  candidatePath: string,
  isInScope: (path: string) => boolean,
): boolean {
  const match = candidatePath.match(TEST_COMPANION_PATTERN);
  if (!match?.groups) {
    return false;
  }
  const sourcePath = `${match.groups.base}.${match.groups.ext}`;
  return isInScope(sourcePath);
}

function isSupportFile(path: string, scopeSet: ReadonlySet<string>): boolean {
  const base = basename(path);
  if (!/\.(?:test|spec)\.[^.]+$/.test(base) && !path.includes('/fixtures/')) {
    return false;
  }

  for (const ownedPath of scopeSet) {
    if (dirname(path) === dirname(ownedPath)) {
      return true;
    }
    const ownedStem = basename(ownedPath).replace(/\.[^.]+$/, '');
    if (base.startsWith(`${ownedStem}.`) || base.startsWith(`${ownedStem}-`)) {
      return true;
    }
  }

  return false;
}

function parseNameStatusOutput(output: string): NameStatusEntry[] {
  if (!output.trim()) {
    return [];
  }

  return output
    .trim()
    .split(/\r?\n/)
    .map((line) => {
      const [statusToken = '', firstPath = '', secondPath = ''] = line.split('\t');
      const status = statusToken[0] ?? '';
      const path = status === 'R' || status === 'C' ? secondPath : firstPath;
      return { status, path: normalizeRepoPath(path) };
    })
    .filter((entry) => entry.status && entry.path);
}

function parseNumstatOutput(output: string): NumstatEntry[] {
  if (!output.trim()) {
    return [];
  }

  return output
    .trim()
    .split(/\r?\n/)
    .map((line) => {
      const [additions = '0', deletions = '0', path = ''] = line.split('\t');
      return {
        path: normalizeRepoPath(path),
        additions: additions === '-' ? 0 : Number.parseInt(additions, 10),
        deletions: deletions === '-' ? 0 : Number.parseInt(deletions, 10),
      };
    })
    .filter((entry) => entry.path && Number.isFinite(entry.additions) && Number.isFinite(entry.deletions));
}

function splitNullDelimited(output: string): string[] {
  return output.split('\0').filter(Boolean);
}

function normalizeGitPaths(paths: string[], context: string): string[] {
  const normalized = paths.map((gitPath) => normalizeGitPath(gitPath, context));
  return [...new Set(normalized)].sort();
}

/**
 * Strictly validate a path reported by git. Ambiguity (absolute paths,
 * `.`/`..` segments, embedded NULs) is a tool error, never silently accepted:
 * an allowlist decision made on a mangled path could fail open.
 */
function normalizeGitPath(gitPath: string, context: string): string {
  if (!gitPath || gitPath.includes('\0') || isAbsolute(gitPath)) {
    throw new ReviewScopeGuardToolFailure({
      commandClass: 'git-path-normalization',
      command: `normalize-git-path (${context})`,
      stderr: `Ambiguous ${context} path from Git: ${JSON.stringify(gitPath)}`,
    });
  }

  const normalized = posix.normalize(gitPath);
  const segments = gitPath.split('/');
  if (
    normalized !== gitPath
    || normalized === '.'
    || segments.some((segment) => segment === '.' || segment === '..' || segment === '')
  ) {
    throw new ReviewScopeGuardToolFailure({
      commandClass: 'git-path-normalization',
      command: `normalize-git-path (${context})`,
      stderr: `Ambiguous ${context} path from Git: ${JSON.stringify(gitPath)}`,
    });
  }

  return gitPath;
}

function normalizeRepoPath(path: string): string {
  return path.trim().replace(/^\.\//, '').replace(/\\/g, '/');
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function runGit(shellRunner: ShellRunner, repoDir: string, command: string): string {
  return String(shellRunner(command, { cwd: repoDir, encoding: 'utf-8' }));
}

/**
 * Run a git command on the scope-resolution critical path, wrapping any
 * failure as a ReviewScopeGuardToolFailure so it surfaces as `status: 'error'`
 * (unverified) instead of masquerading as a policy finding.
 */
function runGitChecked(
  shellRunner: ShellRunner,
  repoDir: string,
  command: string,
  commandClass: string,
): string {
  try {
    return runGit(shellRunner, repoDir, command);
  } catch (error) {
    const execError = error as { status?: number | null; stderr?: unknown; message?: string };
    const stderr = typeof execError.stderr === 'string'
      ? execError.stderr
      : execError.stderr instanceof Buffer
        ? execError.stderr.toString('utf-8')
        : '';
    throw new ReviewScopeGuardToolFailure({
      commandClass,
      command,
      exitCode: typeof execError.status === 'number' ? execError.status : undefined,
      stderr: stderr.trim() || (error instanceof Error ? error.message : String(error)),
    });
  }
}

/** The command that undoes one refused staged/working-tree change in place. */
export function scopeRefusalRestoreCommand(finding: ReviewScopeGuardFinding): string | null {
  if (!finding.path || (finding.observedIn !== 'staged' && finding.observedIn !== 'working-tree')) {
    return null;
  }
  const path = escapeShellArg(finding.path);
  if (finding.status === 'A') {
    // A new file: staged → drop it from the index and disk; untracked → delete it.
    return finding.observedIn === 'staged' ? `git rm -f --quiet -- ${path}` : `rm -f -- ${path}`;
  }
  return `git restore --source=HEAD --staged --worktree -- ${path}`;
}

/**
 * What a reviewer does with a refusal (HOK-3545): restore the refused
 * staged/working-tree paths, then record every refused path as a
 * `scope-violation` finding in the review result and finish with a verdict.
 */
function formatScopeRefusalRemedy(result: ReviewScopeGuardResult): string[] {
  const refused = result.findings.filter(
    (finding) => finding.severity === 'blocker' && isScopeGuardFinding(finding) && finding.path,
  );
  if (refused.length === 0) return [];
  const restore = refused
    .map((finding) => scopeRefusalRestoreCommand(finding))
    .filter((command): command is string => command !== null);
  const findings = refused.map((finding) => ({
    category: REVIEW_SCOPE_VIOLATION_CATEGORY,
    offendingPath: finding.path,
    message: '<why the change needs this path>',
  }));
  return [
    '',
    ...(restore.length > 0
      ? ['Restore the refused uncommitted paths, then re-run the guard:', ...restore.map((command) => `  ${command}`)]
      : []),
    'Record each refused path in the review result findings and finish the review with verdict not_ready:',
    `  ${JSON.stringify(findings)}`,
  ];
}

export function formatReviewScopeGuardResult(result: ReviewScopeGuardResult): string {
  if (result.status === 'pass') {
    return [
      'Review scope guard passed.',
      `Integration ref: ${result.integrationRef}`,
      ...result.ruleAdmittedPaths.map((entry) => `Admitted by rule ${entry.ruleId}: ${entry.path}`),
      result.mergeBase ? `Merge base: ${result.mergeBase}` : undefined,
      `Baseline source: ${result.baselineSource}`,
      `Staged paths checked: ${result.stagedPaths.length}`,
      result.prLookup === 'none' ? REVIEW_SCOPE_GUARD_NO_PR_MESSAGE : undefined,
      result.prLookup === 'found' && result.prNumber != null ? `PR: #${result.prNumber}` : undefined,
    ].filter(Boolean).join('\n');
  }

  if (result.status === 'fail') {
    return [
      'Review scope guard failed:',
      ...result.findings.map((finding) => {
        const location = finding.path ? ` ${finding.path}` : '';
        return `- [${finding.category}]${location} ${finding.message}`;
      }),
      '',
      result.message,
      ...formatScopeRefusalRemedy(result),
    ].join('\n');
  }

  return [
    'Review scope guard could not verify scope (tool error — treat as unverified, not as a pass):',
    REVIEW_SCOPE_GUARD_UNVERIFIED_MESSAGE,
    '',
    `Integration ref: ${result.integrationRef}`,
    result.toolError ? `Failure class: ${result.toolError.commandClass}` : undefined,
    result.toolError ? `Command: ${result.toolError.command}` : undefined,
    result.toolError?.exitCode !== undefined ? `Exit code: ${result.toolError.exitCode}` : undefined,
    result.toolError?.stderr ? `Error: ${result.toolError.stderr}` : undefined,
  ].filter((line) => line !== undefined).join('\n');
}
