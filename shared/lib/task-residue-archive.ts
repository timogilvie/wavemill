/**
 * HOK-3160: archive-then-reap for delivered terminal arms whose worktree
 * still carries residue (uncommitted edits, untracked files, or unpublished
 * commits on a PR-less arm). Writes a durable, inspectable archive under
 * `.wavemill/evals/artifacts/<ID>/retired-arm-residue/<timestamp>/` BEFORE
 * any destructive cleanup. The HOK-3088 "never reap dirty work" rule still
 * holds because the work is preserved as data, not discarded.
 *
 * The archive layout is intentionally boring and git-independent so an
 * operator can `cat`/`cp`/`git apply` it offline:
 *
 *   .wavemill/evals/artifacts/<ID>/retired-arm-residue/<ISO-timestamp>/
 *     ├── index.json          -- provenance (issue, branch, pr, head SHAs,
 *     │                          dirty status, bundle presence, timestamp)
 *     ├── diff.patch          -- `git diff --binary HEAD` (empty file if clean)
 *     ├── untracked/          -- copies of each untracked file (if any)
 *     └── unpublished.bundle  -- `git bundle` of base..branch (PR-less only)
 *
 * Every step is fail-closed: if any step cannot complete, the archive is
 * considered incomplete and the caller must retain the task rather than
 * reap it.
 *
 * A retained arm is archived on every cleanup attempt, so a caller may ask to
 * reuse the newest archive while the residue is unchanged (HOK-3538, see
 * `reuseUnchanged`).
 *
 * @module task-residue-archive
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { millOwnedEntry } from './mill-owned-paths.ts';
import { taskWorktreePathStatus } from './task-worktree-resolver.ts';

export interface ArchiveTaskResidueOptions {
  /** Task worktree path. */
  worktree: string;
  /** Repository directory holding `.wavemill/evals/artifacts/`. */
  repoDir: string;
  /** Linear issue id (`HOK-3160`, `HOK-3160_c`); used as the archive root dir. */
  issue: string;
  /** Local task branch; only used for the bundle range and index provenance. */
  branch?: string;
  /** Fallback base branch (used when the lifecycle contract did not pin one). */
  baseBranch?: string;
  /** PR number if the task had one; empty for a PR-less arm. */
  prNumber?: string;
  /** PR head used as an additional bundle exclusion for merged tasks. */
  prHeadRef?: string;
  /** Test seam matching CleanupDeps; production callers use the shared resolver. */
  taskWorktreeStatus?(repoDir: string, worktree: string): 'registered' | 'unknown';
  /**
   * Return the newest archive instead of writing another one while the residue
   * is unchanged. Task evidence is compared by its task-evidence inventory;
   * telemetry outputs are included here so changed bytes cannot reuse an
   * older archive. Runtime markers may be rewritten during cleanup and do not
   * invalidate an otherwise unchanged archive.
   */
  reuseUnchanged?: boolean;
  /** `now` injection for deterministic tests. Defaults to `new Date().toISOString()`. */
  now?(): string;
  /**
   * Optional git runner override; returns stdout on success, throws on failure.
   * Defaults to invoking `git` via `execFileSync` with the worktree as cwd for
   * worktree-local commands and `repoDir` for repo-local commands.
   */
  git?(args: string[], cwd: string): string;
}

export interface ArchiveTaskResidueResult {
  success: boolean;
  archivePath: string;
  diffPath: string;
  bundlePath?: string;
  /** Durable recovery ref for committed work that is unique to the local head. */
  archiveRef?: string;
  untrackedCount: number;
  /** True when an existing archive already holds this residue. */
  reused: boolean;
  /** Stable, serialized identity of the residue captured by this archive. */
  residueFingerprint?: string;
  failureReason?: string;
}

/** Identity of the residue an archive holds. Compared whole, never in part. */
interface ResidueFingerprint {
  version: 1;
  head: string;
  diffSha256: string;
  untrackedSha256: string;
  /** Commits only the local branch holds, i.e. what the bundle must cover. */
  unpublishedSha256: string;
}

const MAX_UNTRACKED_FILES = 500;
const MAX_UNTRACKED_BYTES_PER_FILE = 10 * 1024 * 1024;

function defaultGit(args: string[], cwd: string): string {
  // The default 1 MiB stdout cap would turn a large residue diff into a read
  // failure; the diff is the archive, so give it room.
  return execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 1024 * 1024 * 1024 });
}

function safeNow(options: ArchiveTaskResidueOptions): string {
  return (options.now ?? (() => new Date().toISOString()))();
}

function sanitizeTimestamp(stamp: string): string {
  return stamp.replace(/[:.]/g, '-');
}

function listUntrackedFiles(options: ArchiveTaskResidueOptions, git: NonNullable<ArchiveTaskResidueOptions['git']>): string[] {
  const worktree = options.worktree;
  const probe = (cwd: string, args: string[]): string | null => {
    try { return git(['-C', cwd, ...args], cwd).trim(); }
    catch { return null; }
  };
  const worktreeStatus = options.taskWorktreeStatus?.(options.repoDir, worktree)
    ?? taskWorktreePathStatus(options.repoDir, worktree, probe).status;
  // Unit fixtures may archive the repository checkout directly; production
  // task paths must always be a registered linked worktree.
  if (worktreeStatus !== 'registered' && resolve(worktree) !== resolve(options.repoDir)) {
    throw new Error('task worktree is not registered');
  }
  // --others --exclude-standard mirrors the porcelain `?? ` output, scoped to
  // files git would not track. We honour .gitignore so build output stays out
  // of the archive. Files are returned as repo-relative paths.
  // allow-settled-attempt: taskWorktreePathStatus above proves this is registered or exactly the repo checkout.
  const out = git(['-C', worktree, 'ls-files', '--others', '--exclude-standard', '-z'], worktree);
  // allow-settled-attempt: taskWorktreePathStatus above proves this is registered or exactly the repo checkout.
  const ignored = git(['-C', worktree, 'ls-files', '--others', '--ignored', '--exclude-standard', '-z'], worktree);
  const paths = out ? out.split('\0').filter((entry) => entry.length > 0) : [];
  // Owned ignored outputs are absent from the default untracked inventory.
  // Discover them through MILL_OWNED_PATHS; evidence-class paths are captured
  // by the task-evidence inventory and the archiver's normal path list.
  const ownedIgnored = ignored ? ignored.split('\0').filter((path) => {
    if (!path || path === '.wavemill/evals/artifacts' || path.startsWith('.wavemill/evals/artifacts/')) return false;
    const owned = millOwnedEntry(path);
    return Boolean(owned && owned.disposition !== 'evidence');
  }) : [];
  return [...new Set([...paths, ...ownedIgnored])].sort();
}

function copyUntrackedFile(worktree: string, archiveDir: string, relPath: string): boolean {
  const source = resolve(worktree, relPath);
  const destDir = resolve(archiveDir, 'untracked', dirname(relPath));
  const dest = resolve(archiveDir, 'untracked', relPath);
  if (!existsSync(source)) return false;
  const stats = statSync(source);
  if (!stats.isFile() || stats.size > MAX_UNTRACKED_BYTES_PER_FILE) return false;
  mkdirSync(destDir, { recursive: true });
  copyFileSync(source, dest);
  return true;
}

function resolveBaseRefs(options: ArchiveTaskResidueOptions): string[] {
  const base = options.baseBranch?.trim() || 'auto/integration';
  if (base.startsWith('refs/')) return [base];
  if (base.startsWith('origin/')) return [base, base.slice('origin/'.length)];
  return [`origin/${base}`, base];
}

/** Use the task worktree as a fallback when the archive/state directory is not a Git checkout. */
function gitRepositoryDir(options: ArchiveTaskResidueOptions, git: NonNullable<ArchiveTaskResidueOptions['git']>): string {
  for (const candidate of [options.repoDir, options.worktree]) {
    try {
      git(['-C', candidate, 'rev-parse', '--show-toplevel'], candidate);
      return candidate;
    } catch { /* try the other repository location */ }
  }
  throw new Error('no git repository for residue archive');
}

function sha256(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

/** Digest of the task-owned files in `paths` under `root`; throws when one is unreadable. */
function digestTaskFiles(root: string, paths: string[]): string {
  const entries = paths.filter((path) => {
    const owned = millOwnedEntry(path);
    return !owned || owned.disposition === 'telemetry';
  }).sort().map((path) => {
    const file = join(root, path);
    const stats = statSync(file);
    if (!stats.isFile() || stats.size > MAX_UNTRACKED_BYTES_PER_FILE) throw new Error(`not archivable: ${path}`);
    return [path, (stats.mode & 0o111) !== 0, sha256(readFileSync(file))];
  });
  return sha256(JSON.stringify(entries));
}

function listUnpublishedCommits(options: ArchiveTaskResidueOptions, git: NonNullable<ArchiveTaskResidueOptions['git']>): string {
  const gitRepo = gitRepositoryDir(options, git);
  const worktreeHead = git(['-C', options.worktree, 'rev-parse', '--verify', 'HEAD^{commit}'], options.worktree).trim();
  let target = worktreeHead;
  if (options.branch?.trim()) {
    try {
      target = git(['-C', gitRepo, 'rev-parse', '--verify', `${options.branch}^{commit}`], gitRepo).trim();
    } catch {
      // A registered detached worktree can outlive its branch ref. Its
      // verified HEAD is the authoritative tip for the residue fingerprint.
    }
  }
  for (const base of resolveBaseRefs(options)) {
    try {
      git(['-C', gitRepo, 'rev-parse', '--verify', `${base}^{commit}`], gitRepo);
    } catch {
      continue;
    }
    const range = [target, `^${base}`];
    if (options.prHeadRef?.trim()) {
      try {
        git(['-C', options.repoDir, 'rev-parse', '--verify', `${options.prHeadRef}^{commit}`], options.repoDir);
        range.push(`^${options.prHeadRef}`);
      } catch { /* the full base..branch range still preserves the work */ }
    }
    return git(['-C', gitRepo, 'rev-list', ...range], gitRepo);
  }
  throw new Error('no resolvable base');
}

/** Fingerprint the worktree as it is now; undefined when any input cannot be read. */
function fingerprintResidue(options: ArchiveTaskResidueOptions, git: NonNullable<ArchiveTaskResidueOptions['git']>): ResidueFingerprint | undefined {
  try {
    const head = git(['-C', options.worktree, 'rev-parse', 'HEAD'], options.worktree).trim();
    if (!head) return undefined;
    return {
      version: 1,
      head,
      diffSha256: sha256(git(['-C', options.worktree, 'diff', '--binary', 'HEAD'], options.worktree)),
      untrackedSha256: digestTaskFiles(options.worktree, listUntrackedFiles(options, git)),
      unpublishedSha256: sha256(listUnpublishedCommits(options, git)),
    };
  } catch {
    return undefined;
  }
}

/** Current complete worktree residue identity, or undefined when it cannot be read. */
export function taskResidueFingerprint(options: ArchiveTaskResidueOptions): string | undefined {
  const fingerprint = fingerprintResidue(options, options.git ?? defaultGit);
  return fingerprint ? JSON.stringify(fingerprint) : undefined;
}

/**
 * The newest archive, if it is complete and holds exactly the current residue.
 * Older archives are never considered, and the archived bytes are re-checked
 * against the recorded fingerprint, so a damaged archive is a miss.
 */
function findReusableArchive(options: ArchiveTaskResidueOptions, current: ResidueFingerprint): ArchiveTaskResidueResult | undefined {
  const archivePath = findLatestResidueArchive(resolve(options.repoDir), options.issue);
  if (!archivePath) return undefined;
  try {
    const index = JSON.parse(readFileSync(join(archivePath, 'index.json'), 'utf-8'));
    const diffPath = join(archivePath, 'diff.patch');
    const bundlePath = index.hasBundle ? join(archivePath, 'unpublished.bundle') : undefined;
    const matches = isDeepStrictEqual(index.fingerprint, current)
      && index.branch === (options.branch ?? '')
      && index.baseBranch === (options.baseBranch ?? '')
      && index.prNumber === (options.prNumber ?? '')
      && index.prHeadRef === (options.prHeadRef ?? '')
      && sha256(readFileSync(diffPath)) === current.diffSha256
      && digestTaskFiles(join(archivePath, 'untracked'), index.untrackedFiles) === current.untrackedSha256
      && (!bundlePath || sha256(readFileSync(bundlePath)) === index.bundleSha256);
    if (!matches) return undefined;
    return { success: true, reused: true, archivePath, diffPath, bundlePath, archiveRef: index.archiveRef || undefined, untrackedCount: index.untrackedCount, residueFingerprint: JSON.stringify(current) };
  } catch {
    return undefined;
  }
}

/** Create a new archive directory; a timestamp already taken gets a suffix that sorts after it. */
function createArchiveDir(archiveRoot: string, stampDir: string): string {
  mkdirSync(archiveRoot, { recursive: true });
  for (let attempt = 0; ; attempt += 1) {
    const path = join(archiveRoot, attempt === 0 ? stampDir : `${stampDir}-${String(attempt).padStart(3, '0')}`);
    try {
      mkdirSync(path);
      return path;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
}

/**
 * Archive a terminal task's worktree residue. Returns `{ success: true, ... }`
 * only when every step completed and the archive directory is on disk with
 * at minimum an `index.json` and a `diff.patch`. On any failure the result
 * reports `success: false` with a short `failureReason`; the caller treats a
 * failure as retention. Partial archive directories are left on disk for
 * inspection and never override later successful runs (each run writes to a
 * new timestamped subdirectory).
 */
export function archiveTaskResidue(options: ArchiveTaskResidueOptions): ArchiveTaskResidueResult {
  const git = options.git ?? defaultGit;
  const timestamp = safeNow(options);
  const stampDir = sanitizeTimestamp(timestamp);
  const archiveRoot = resolve(options.repoDir, '.wavemill', 'evals', 'artifacts', options.issue, 'retired-arm-residue');
  let archivePath = join(archiveRoot, stampDir);
  let diffPath = join(archivePath, 'diff.patch');
  const result: ArchiveTaskResidueResult = {
    success: false,
    archivePath,
    diffPath,
    untrackedCount: 0,
    reused: false,
  };

  if (!options.worktree || !existsSync(options.worktree)) {
    result.failureReason = 'worktree_absent';
    return result;
  }

  const fingerprint = fingerprintResidue(options, git);
  if (options.reuseUnchanged && fingerprint) {
    const reusable = findReusableArchive(options, fingerprint);
    if (reusable) return reusable;
  }

  // Capture diff and untracked list BEFORE creating the archive directory.
  // The archive lives under `.wavemill/evals/artifacts/<ID>/` which may be
  // inside the worktree; listing untracked after mkdir would otherwise count
  // archive-created directories as fresh untracked entries.
  // Both reads fail closed (HOK-3528): an archive that could not read the
  // tracked diff or the untracked list holds none of that residue, so it must
  // not report success. `--binary` keeps binary edits in the patch; without it
  // the patch only says "Binary files differ" and the bytes are not archived.
  let diffBody = '';
  try {
    diffBody = git(['-C', options.worktree, 'diff', '--binary', 'HEAD'], options.worktree);
  } catch (error) {
    result.failureReason = `archive_diff_read_failed:${(error as Error).message}`;
    return result;
  }

  let untracked: string[] = [];
  try {
    untracked = listUntrackedFiles(options, git);
  } catch (error) {
    result.failureReason = `archive_untracked_list_failed:${(error as Error).message}`;
    return result;
  }
  if (untracked.length > MAX_UNTRACKED_FILES) {
    result.failureReason = 'archive_untracked_overflow';
    return result;
  }

  try {
    archivePath = createArchiveDir(archiveRoot, stampDir);
    diffPath = join(archivePath, 'diff.patch');
    result.archivePath = archivePath;
    result.diffPath = diffPath;
  } catch (error) {
    result.failureReason = `archive_mkdir_failed:${(error as Error).message}`;
    return result;
  }

  // Step 1: write the diff captured above.
  try {
    writeFileSync(diffPath, diffBody, 'utf-8');
  } catch (error) {
    result.failureReason = `archive_diff_write_failed:${(error as Error).message}`;
    return result;
  }

  // Step 2: copy the pre-captured untracked file list.
  for (const rel of untracked) {
    try {
      if (copyUntrackedFile(options.worktree, archivePath, rel)) {
        result.untrackedCount += 1;
      } else {
        // Never report a complete archive if a discovered untracked file was
        // not copied (including size-limited or non-regular files). Callers
        // reset/clean only after success, so this must retain the worktree.
        result.failureReason = `archive_untracked_copy_incomplete:${rel}`;
        return result;
      }
    } catch (error) {
      result.failureReason = `archive_untracked_copy_failed:${rel}:${(error as Error).message}`;
      return result;
    }
  }

  // Step 3: bundle commits not reachable from the base or merged PR head.
  // A merged PR can still have unique local commits (for example a local
  // post-merge edit); those must remain recoverable before the branch is reaped.
  const hasPr = Boolean(options.prNumber && options.prNumber.trim());
  const bundlePath = join(archivePath, 'unpublished.bundle');
  let bundleWritten = false;
  let archiveRef: string | undefined;
  if (options.branch) {
    // Try the configured base refs in order; the first that git can resolve
    // wins. Falls back to the local-only base when `origin/<base>` is not
    // present (fresh clone, test fixtures, or detached worktrees).
    let resolvedBundleBase = '';
    let bundleRequired = false;
    let bundleFailure = '';
    let bundleTarget = options.branch;
    let uniqueHead = '';
    let bundleRepo = '';
    try {
      bundleRepo = gitRepositoryDir(options, git);
    } catch (error) {
      result.failureReason = `archive_bundle_repo_missing:${(error as Error).message}`;
      return result;
    }
    try {
      uniqueHead = git(['-C', options.worktree, 'rev-parse', '--verify', 'HEAD^{commit}'], options.worktree).trim();
    } catch (error) {
      result.failureReason = `archive_bundle_head_read_failed:${(error as Error).message}`;
      return result;
    }
    try {
      const branchHead = git(['-C', bundleRepo, 'rev-parse', '--verify', `${options.branch}^{commit}`], bundleRepo).trim();
      if (branchHead !== uniqueHead) bundleTarget = uniqueHead;
    } catch {
      // A registered detached worktree can outlive its task branch ref. Its
      // verified HEAD remains a valid bundle target in the shared object DB.
      bundleTarget = uniqueHead;
    }
    let range: string[] = [];
    for (const base of resolveBaseRefs(options)) {
      try {
        git(['-C', bundleRepo, 'rev-parse', '--verify', `${base}^{commit}`], bundleRepo);
      } catch {
        continue;
      }
      resolvedBundleBase = base;
      try {
        const excludes = [`^${base}`];
        if (hasPr) {
          // The PR head is supplied as a durable ref by cleanup evidence where
          // available; absent/unresolvable heads still leave base as a valid
          // archive boundary.
          const prHead = options.prHeadRef?.trim();
          if (prHead) {
            try {
              git(['-C', bundleRepo, 'rev-parse', '--verify', `${prHead}^{commit}`], bundleRepo);
              excludes.push(`^${prHead}`);
            } catch {
              // The PR head is not locally available; bundling the full local
              // branch still preserves every unique commit safely.
            }
          }
        }
        range = [bundleTarget, ...excludes];
        const commitCount = Number(git(['-C', bundleRepo, 'rev-list', '--count', ...range], bundleRepo).trim());
        bundleRequired = Number.isFinite(commitCount) && commitCount > 0;
        if (!bundleRequired) {
          const proofHeads = [base, ...(hasPr && options.prHeadRef?.trim() ? [options.prHeadRef.trim()] : [])];
          const provenReachable = proofHeads.some((proofHead) => {
            try {
              git(['-C', bundleRepo, 'merge-base', '--is-ancestor', bundleTarget, proofHead], bundleRepo);
              return true;
            } catch {
              return false;
            }
          });
          if (!provenReachable) {
            // An empty exclusion range is not itself proof that the head is
            // published. Preserve it unless ancestry to PR head or base is
            // positively verified.
            bundleRequired = true;
            range = [bundleTarget];
          }
        }
      } catch (error) {
        bundleFailure = `archive_bundle_range_failed:${(error as Error).message}`;
        continue;
      }
      if (!bundleRequired) break;
      const candidateRef = `refs/archive/wavemill/${options.issue}-${uniqueHead.slice(0, 8)}`;
      let refPreexisted = false;
      try {
        git(['-C', bundleRepo, 'rev-parse', '--verify', '--quiet', candidateRef], bundleRepo);
        refPreexisted = true;
      } catch {
        refPreexisted = false;
      }
      try {
        git(['-C', bundleRepo, 'update-ref', candidateRef, uniqueHead], bundleRepo);
      } catch (error) {
        result.failureReason = `archive_ref_write_failed:${(error as Error).message}`;
        return result;
      }
      if (bundleTarget === uniqueHead) range[0] = candidateRef;
      // Bundle the task branch name so recovery consumers can use its expected
      // advertised head; for a detached worktree, use the durable archive ref
      // because a raw object ID is not advertised as a bundle head.
      try {
        git(['-C', bundleRepo, 'bundle', 'create', bundlePath, ...range], bundleRepo);
        bundleWritten = existsSync(bundlePath);
        if (!bundleWritten) bundleFailure = 'archive_bundle_missing_after_create';
      } catch (error) {
        bundleFailure = `archive_bundle_create_failed:${(error as Error).message}`;
      }
      if (bundleWritten) {
        archiveRef = candidateRef;
        result.archiveRef = archiveRef;
        break;
      }
      // A failed bundle must not leave behind a durable ref that claims the
      // commits were archived. Drop the ref this attempt created.
      if (!refPreexisted) {
        try {
          git(['-C', bundleRepo, 'update-ref', '-d', candidateRef], bundleRepo);
        } catch {
          // Best effort: the failure reason below still refuses the reap.
        }
      }
    }
    // A PR-less arm with unpublished commits is only safe to reap after its
    // bundle is actually on disk. Do not silently convert a failed bundle
    // into an archive without the commits it was meant to preserve.
    if (!resolvedBundleBase) {
      result.failureReason = 'archive_bundle_base_missing';
      return result;
    }
    if (bundleRequired && !bundleWritten) {
      result.failureReason = bundleFailure || 'archive_bundle_create_failed';
      return result;
    }
    if (bundleWritten) {
      result.bundlePath = bundlePath;
    }
  }

  // Step 4: index.json with provenance.
  let localHead = '';
  try {
    localHead = git(['-C', options.worktree, 'rev-parse', 'HEAD'], options.worktree).trim();
  } catch {
    localHead = '';
  }
  // A worktree that changed during the capture may not match what was copied:
  // without a fingerprint this archive is never reused.
  const stableFingerprint = isDeepStrictEqual(fingerprint, fingerprintResidue(options, git)) ? fingerprint : undefined;
  const index = {
    schemaVersion: 1 as const,
    issue: options.issue,
    branch: options.branch ?? '',
    baseBranch: options.baseBranch ?? '',
    prNumber: options.prNumber ?? '',
    prHeadRef: options.prHeadRef ?? '',
    worktree: options.worktree,
    localHead,
    archivedAt: timestamp,
    diffBytes: Buffer.byteLength(diffBody, 'utf-8'),
    untrackedFiles: untracked,
    untrackedCount: result.untrackedCount,
    bundlePath: bundleWritten ? relative(archivePath, bundlePath) : '',
    hasBundle: bundleWritten,
    bundleSha256: bundleWritten ? sha256(readFileSync(bundlePath)) : '',
    archiveRef: archiveRef ?? '',
    fingerprint: stableFingerprint,
    diffPath: relative(archivePath, diffPath),
    reason: hasPr ? 'retired-arm-residue' : 'pr-less-arm-residue',
  };
  try {
    writeFileSync(join(archivePath, 'index.json'), `${JSON.stringify(index, null, 2)}\n`, 'utf-8');
  } catch (error) {
    result.failureReason = `archive_index_write_failed:${(error as Error).message}`;
    return result;
  }

  result.success = true;
  result.residueFingerprint = stableFingerprint ? JSON.stringify(stableFingerprint) : undefined;
  return result;
}

/**
 * Discover the newest residue archive for a task, if any.  Used by the
 * dashboard "delivered-and-archived" aggregate and the cleanup episode
 * provenance; never affects the archive itself.
 */
export function findLatestResidueArchive(repoDir: string, issue: string): string | undefined {
  const root = join(repoDir, '.wavemill', 'evals', 'artifacts', issue, 'retired-arm-residue');
  if (!existsSync(root)) return undefined;
  let entries: string[] = [];
  try {
    entries = readdirSync(root).sort();
  } catch {
    return undefined;
  }
  if (entries.length === 0) return undefined;
  return join(root, entries[entries.length - 1]);
}
