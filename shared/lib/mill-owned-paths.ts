/** The sole inventory of paths written by Wavemill inside a task worktree. */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isOrphanSafeTaskEvidence, TASK_EVIDENCE_NAMES } from './task-artifact-lookup.ts';
import { execArgvCommand } from './shell-utils.ts';

export type MillOwnedDisposition = 'evidence' | 'telemetry' | 'runtime';
export interface MillOwnedPath { pattern: string; disposition: MillOwnedDisposition; destination?: string; gitignore?: boolean; orphanSafe?: boolean }
export const MILL_OWNED_PATHS: readonly MillOwnedPath[] = [
  { pattern: '.wavemill/observer-findings.jsonl', disposition: 'telemetry', destination: '.wavemill/observer-findings.jsonl', gitignore: true }, { pattern: '.wavemill/task-size-estimates.jsonl', disposition: 'telemetry', destination: '.wavemill/task-size-estimates.jsonl', gitignore: true }, { pattern: '.wavemill/evals/prompt-registry.jsonl', disposition: 'telemetry', destination: '.wavemill/evals/prompt-registry.jsonl', gitignore: true },
  { pattern: 'prompt-registry.jsonl', disposition: 'telemetry', destination: '.wavemill/evals/prompt-registry.jsonl' },
  // Existing eval output is disposable runtime state; the registry row above
  // wins first so its telemetry destination remains explicit.
  { pattern: '.wavemill/challenge-intents/**', disposition: 'runtime', gitignore: true },
  { pattern: '.wavemill/evals/**', disposition: 'runtime', gitignore: true },
  { pattern: '.wavemill/audits/**', disposition: 'runtime', gitignore: true },
  ...TASK_EVIDENCE_NAMES.map(pattern => ({ pattern: `features/*/${pattern}`, disposition: 'evidence' as const, orphanSafe: isOrphanSafeTaskEvidence(pattern) })), { pattern: 'features/*/.*-result.attempt-*.json', disposition: 'evidence' }, { pattern: 'features/*/.*', disposition: 'runtime' },
  ...['.needs-attention','.ready-bypass-warned','.coding-complete','.workflow-aborted','.coding-blocked-completion.json','.condition-reconcile.jsonl','.ready-waiting-on.json','.challenge-intent.json','challenge-intent.json','selected-task.json','.phase-config.json','.coding-uncommitted-output*','.blocked-completion-announced','.retry-stage-exit-leftover-*','.plan-approved','.stale-artifacts/**','ready-checked-head','.*/**'].map(pattern => ({ pattern: `features/*/${pattern}`, disposition: 'runtime' as const })),
  { pattern: '.claude/settings.local.json', disposition: 'runtime' }, { pattern: '.wavemill-config.local.json', disposition: 'runtime' },
  ...['.wavemill/workflow-state.json','.wavemill/native-status.json','.wavemill/quota-state.json','.wavemill/quota-state.lock','.wavemill/merge-queue-selection.json','.wavemill/registry/**','.wavemill/manifests/**','.wavemill/invariant-violations.jsonl','.wavemill/state-schema-violations.jsonl','.wavemill/condition-reconcile.jsonl','.wavemill/observer-dedup/prompt-cache/**','.wavemill/cache/**','.wavemill/logs/**','.wavemill/hokusai/**','.wavemill/state/**','.wavemill/locks/**','.wavemill/runs/**','.wavemill/session-events/**','.wavemill/artifacts/**','.wavemill/tool-decisions/**','.wavemill/merge-retry/**','.wavemill/runtime-env/**','.wavemill/linear-retry-drain.last-run','.wavemill/workflow-state.json.bak-*','.wavemill/ledger.sqlite*'].map(pattern => ({ pattern, disposition: 'runtime' as const, gitignore: true })),
  { pattern: '.wavemill/context/invariant-index.md', disposition: 'runtime', gitignore: true },
] as const;

function globRegex(pattern: string): RegExp {
  if (pattern.endsWith('/**')) return new RegExp(`^${globRegex(pattern.slice(0, -3)).source.slice(1, -1)}(?:/.*)?$`);
  return new RegExp(`^${pattern.split('/').map(segment => segment === '**' ? '.*' : segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\\\*/g, '[^/]*')).join('/')}$`);
}
export function millOwnedEntry(path: string): MillOwnedPath | undefined {
  const normalized = path.replace(/\\/g, '/').replace(/^\.\//, '');
  if (normalized.split('/').includes('..')) return undefined;
  return MILL_OWNED_PATHS.find(entry => globRegex(entry.pattern).test(normalized));
}
/** Mill-owned evidence can be discarded at terminal cleanup only after its inventory archive verifies its bytes. */
export function isMillOwnedEvidencePath(path: string): boolean {
  return millOwnedEntry(path)?.disposition === 'evidence';
}
export interface TerminalDirtyPartition {
  ownedUntrackedEvidence: string[];
  ownedUntrackedOutput: string[];
  ownedTrackedEvidence: string[];
  foreign: string[];
}
/** Terminal cleanup's dirt partition; completion-gate filtering remains unchanged. */
export function partitionTerminalDirtyStatus(raw: string): TerminalDirtyPartition {
  const result: TerminalDirtyPartition = { ownedUntrackedEvidence: [], ownedUntrackedOutput: [], ownedTrackedEvidence: [], foreign: [] };
  for (const line of raw.split(/\r?\n/).filter(Boolean)) {
    const match = /^([ MADRCU?!]{2}) (.+)$/.exec(line);
    if (!match) { result.foreign.push(line); continue; }
    const status = match[1];
    const path = match[2].split(' -> ').at(-1) ?? match[2];
    const owned = millOwnedEntry(path);
    if ((status === '??' || status === '!!') && owned?.disposition === 'evidence') result.ownedUntrackedEvidence.push(line);
    else if ((status === '??' || status === '!!') && owned) result.ownedUntrackedOutput.push(line);
    else if (status !== '??' && status !== '!!' && isMillOwnedEvidencePath(path)) result.ownedTrackedEvidence.push(line);
    else result.foreign.push(line);
  }
  return result;
}
export function isMillOwnedDirtyLine(line: string): boolean {
  // Only untracked or ignored owned outputs may disappear from the dirty decision.
  // Every tracked change remains task work, regardless of its path.
  const match = /^([ MADRCU?!]{2}) (.+)$/.exec(line);
  return !!match && (match[1] === '??' || match[1] === '!!') && !!millOwnedEntry(match[2]);
}
export function filterMillOwnedDirtyStatus(raw: string): string[] {
  return raw.split('\n').filter(Boolean).filter(line => !isMillOwnedDirtyLine(line));
}

/** Facts about a path that determine whether it is task work or filtered output. */
export interface TaskWorkFacts {
  tracked: boolean;
  gitignored: boolean;
}

/** Decides whether a path is real task work or filtered output (mill-owned untracked or gitignored untracked). */
export function isTaskWorkPath(path: string, facts: TaskWorkFacts): boolean {
  if (facts.tracked) return true; // HOK-3503 rule 2: tracked always stays
  if (millOwnedEntry(path) !== undefined) return false; // untracked mill output
  if (facts.gitignored) return false; // untracked + gitignored — explicit, named rule
  return true; // untracked, not mill-owned, not gitignored: real new task work
}

/** Filters a set of paths, dropping those that fail `isTaskWorkPath` given their facts. */
export function filterTaskWorkPaths(paths: readonly string[], facts: ReadonlyMap<string, TaskWorkFacts>): string[] {
  return paths.filter((p) => isTaskWorkPath(p, facts.get(p) ?? { tracked: false, gitignored: false }));
}

/** Node's 1 MiB default is smaller than one real worktree's untracked path list. */
export const GIT_PATH_LIST_MAX_BUFFER = 256 * 1024 * 1024;

/** Gathers tracked and gitignored facts for a set of paths via batched git calls. */
export function gatherTaskWorkFacts(repoDir: string, paths: readonly string[]): Map<string, TaskWorkFacts> {
  const result = new Map<string, TaskWorkFacts>();
  if (paths.length === 0) return result;

  // Normalize paths for consistent lookup
  const normalize = (p: string) => p.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/$/, '');
  const normalizedPaths = paths.map(normalize);
  const uniqueNormalized = [...new Set(normalizedPaths)];

  // First git call: determine which paths are tracked. Argv-based (never a
  // shell string): a path like `$(...)` must stay inert, not run as a command.
  // `ls-files` exits 0 regardless of how many paths match; any other exit
  // code is a real git failure (mirrors computeBranchOwnTouchSet's
  // throw-on-nonzero-exit convention, not execArgvCommand's own `failed`,
  // which only flags an ENOENT on the git binary itself).
  // List the whole index rather than passing the paths: a worktree's untracked
  // files (node_modules) overflow the OS argument limit.
  const tracked = new Set<string>();
  const lsFiles = execArgvCommand('git', ['-C', repoDir, 'ls-files', '-z'], { encoding: 'utf8', maxBuffer: GIT_PATH_LIST_MAX_BUFFER });
  if (lsFiles.exitCode !== 0) {
    throw new Error(`git ls-files failed in ${repoDir}: ${lsFiles.stderr.trim()}`);
  }
  for (const line of lsFiles.stdout.split('\0').filter(Boolean)) {
    tracked.add(normalize(line));
  }

  // Second git call: determine which paths are gitignored (check all paths, including tracked ones for accuracy).
  // `check-ignore` exits 1 for its normal "no path is ignored" case — that is
  // not a failure; anything else is, including -1 (git killed or its output cut off).
  const gitignored = new Set<string>();
  const checkIgnore = execArgvCommand('git', ['-C', repoDir, 'check-ignore', '--stdin', '-z'], {
    encoding: 'utf8',
    input: uniqueNormalized.join('\0'),
    maxBuffer: GIT_PATH_LIST_MAX_BUFFER,
  });
  if (checkIgnore.exitCode !== 0 && checkIgnore.exitCode !== 1) {
    throw new Error(`git check-ignore failed in ${repoDir}: ${checkIgnore.stderr.trim()}`);
  }
  for (const line of checkIgnore.stdout.split('\0').filter(Boolean)) {
    gitignored.add(normalize(line));
  }

  // Populate result map for all input paths
  for (const path of paths) {
    const norm = normalize(path);
    result.set(path, {
      tracked: tracked.has(norm),
      gitignored: gitignored.has(norm),
    });
  }

  return result;
}

// Discard takes `<wt_dir> [release_list]`: evidence is removed only while its
// bytes match a `<sha256> <name>` line from archive-task-evidence. With
// `--list-evidence` it removes nothing and prints untracked evidence paths.
export function renderMillOwnedShell(): string {
  // Newline-delimit rows so Bash reads the literal inventory without expanding
  // its glob patterns against the monitor's current directory.
  const rows = MILL_OWNED_PATHS.map(entry => `${entry.pattern}|${entry.destination ?? ''}|${entry.disposition}|${entry.orphanSafe ? 'orphan-safe' : ''}`).join('\n');
  const arg = '$' + '{1:-}';
  const normalizedArg = '$' + '{1#./}';
  const status = '$' + '{1:0:2}';
  const linePath = '$' + '{1:3}';
  const extractedPath = '$' + '{line:3}';
  const telemetryPath = '$' + '{telemetry_path#"$wt_dir"/}';
  const repo = '$' + '{REPO_DIR:-}';
  const repoValue = '$' + '{REPO_DIR}';
  const releaseArg = '$' + '{2:-}';
  const extractedStatus = '$' + '{line:0:2}';
  const listArg = '$' + '{3:-}';
  const evidenceName = '$' + '{path#features/*/}';
  const shaOut = '$' + '{out%% *}';
  const observer = MILL_OWNED_PATHS.find(e => e.pattern === '.wavemill/observer-findings.jsonl')!.pattern;
  return `# Generated by tools/check-mill-owned-paths.ts from mill-owned-paths.ts.\n`+
`MILL_OWNED_PATH_ROWS='${rows}'\n`+
`WAVEMILL_CONTROLLER_OBSERVER_ARTIFACT="${observer}"\n`+
`wavemill_mill_owned_path() { local path="${normalizedArg}" row pattern destination disposition orphan_safe tail; while IFS= read -r row; do IFS='|' read -r pattern destination disposition orphan_safe <<< "$row"; if [[ "$pattern" == features/* ]]; then [[ "$path" == features/* ]] || continue; tail="${'$'}{path#features/}"; [[ "$tail" == */* ]] || continue; tail="${'$'}{tail#*/}"; [[ "$tail" != */* || "$pattern" == *'/**' ]] || continue; case "$tail" in ${'$'}{pattern#features/*/}) return 0 ;; esac; continue; fi; case "$path" in $pattern) return 0 ;; esac; done <<< "$MILL_OWNED_PATH_ROWS"; return 1; }\n`+
`wavemill_mill_owned_disposition() { local path="${normalizedArg}" row pattern destination disposition orphan_safe tail; while IFS= read -r row; do IFS='|' read -r pattern destination disposition orphan_safe <<< "$row"; if [[ "$pattern" == features/* ]]; then [[ "$path" == features/* ]] || continue; tail="${'$'}{path#features/}"; [[ "$tail" == */* ]] || continue; tail="${'$'}{tail#*/}"; [[ "$tail" != */* || "$pattern" == *'/**' ]] || continue; case "$tail" in ${'$'}{pattern#features/*/}) printf '%s\\n' "$disposition"; return 0 ;; esac; continue; fi; case "$path" in $pattern) printf '%s\\n' "$disposition"; return 0 ;; esac; done <<< "$MILL_OWNED_PATH_ROWS"; return 1; }\n`+
`wavemill_mill_owned_orphan_safe() { local path="${normalizedArg}" row pattern destination disposition orphan_safe tail; while IFS= read -r row; do IFS='|' read -r pattern destination disposition orphan_safe <<< "$row"; if [[ "$pattern" == features/* ]]; then [[ "$path" == features/* ]] || continue; tail="${'$'}{path#features/}"; [[ "$tail" == */* ]] || continue; tail="${'$'}{tail#*/}"; [[ "$tail" != */* || "$pattern" == *'/**' ]] || continue; case "$tail" in ${'$'}{pattern#features/*/}) [[ "$orphan_safe" == orphan-safe ]]; return ;; esac; continue; fi; case "$path" in $pattern) [[ "$orphan_safe" == orphan-safe ]]; return ;; esac; done <<< "$MILL_OWNED_PATH_ROWS"; return 1; }\n`+
`wavemill_mill_owned_telemetry_destination() { local path="${arg}" row pattern destination disposition orphan_safe; while IFS= read -r row; do IFS='|' read -r pattern destination disposition orphan_safe <<< "$row"; if [[ "$path" == "$pattern" && -n "$destination" ]]; then printf '%s\n' "$destination"; return 0; fi; done <<< "$MILL_OWNED_PATH_ROWS"; return 1; }\n`+
`wavemill_mill_owned_dirty_line() { [[ "${status}" == '??' || "${status}" == '!!' ]] && wavemill_mill_owned_path "${linePath}"; }\n`+
`wavemill_worktree_dirty_status() { local wt_dir="${arg}" raw_status line; raw_status="$(git -C "$wt_dir" status --porcelain --untracked-files=all 2>/dev/null)" || return 1; while IFS= read -r line; do [[ -z "$line" ]] && continue; wavemill_mill_owned_dirty_line "$line" || printf '%s\n' "$line"; done <<< "$raw_status"; }\n`+
`wavemill_mill_owned_sha256() { local out; if command -v shasum >/dev/null 2>&1; then out="$(shasum -a 256 "${arg}" 2>/dev/null)" || return 1; elif command -v sha256sum >/dev/null 2>&1; then out="$(sha256sum "${arg}" 2>/dev/null)" || return 1; else return 1; fi; printf '%s\\n' "${shaOut}"; }\n`+
`wavemill_mill_owned_evidence_released() { local wt_dir="${arg}" path="${releaseArg}" list="${listArg}" name sha; [[ -n "$list" && -f "$list" && -f "$wt_dir/$path" && ! -L "$wt_dir/$path" ]] || return 1; name="${evidenceName}"; sha="$(wavemill_mill_owned_sha256 "$wt_dir/$path")" || return 1; [[ -n "$sha" ]] && grep -Fxq -- "$sha $name" "$list"; }\n`+
`wavemill_discard_mill_owned_untracked() { local wt_dir="${arg}" release_list="${releaseArg}" line path disposition destination telemetry_path migration_failed; [[ -n "$wt_dir" && -d "$wt_dir" ]] || return 0; while IFS= read -r line; do wavemill_mill_owned_dirty_line "$line" || continue; path="${extractedPath}"; [[ "$path" != /* && "$path" != *../* ]] || continue; disposition="$(wavemill_mill_owned_disposition "$path" 2>/dev/null || true)"; if [[ "$release_list" == --list-evidence ]]; then [[ "$disposition" == evidence && "${extractedStatus}" == '??' ]] && printf '%s\\n' "$path"; continue; fi; if [[ "$disposition" == evidence ]]; then wavemill_mill_owned_evidence_released "$wt_dir" "$path" "$release_list" || continue; fi; git -C "$wt_dir" ls-files --error-unmatch -- "$path" >/dev/null 2>&1 && continue; migration_failed=false; if [[ -d "$wt_dir/$path" ]]; then while IFS= read -r -d '' telemetry_path; do destination="$(wavemill_mill_owned_telemetry_destination "${telemetryPath}" 2>/dev/null || true)"; [[ -z "$destination" ]] && continue; if [[ -z "${repo}" || ! -d "${repo}" ]] || ! mkdir -p "${repoValue}/$(dirname "$destination")" || ! cat "$telemetry_path" >> "${repoValue}/$destination"; then printf '[warn] mill-owned: could not migrate %s to %s\\n' "${telemetryPath}" "${repoValue}/$destination" >&2; migration_failed=true; fi; done < <(find "$wt_dir/$path" -type f -print0); fi; destination="$(wavemill_mill_owned_telemetry_destination "$path" 2>/dev/null || true)"; if [[ -n "$destination" ]] && { [[ ! -f "$wt_dir/$path" || -L "$wt_dir/$path" ]] || [[ -z "${repo}" || ! -d "${repo}" ]] || ! mkdir -p "${repoValue}/$(dirname "$destination")" || ! cat "$wt_dir/$path" >> "${repoValue}/$destination"; }; then printf '[warn] mill-owned: could not migrate %s to %s\\n' "$path" "${repoValue}/$destination" >&2; migration_failed=true; fi; [[ "$migration_failed" == true ]] && continue; rm -rf -- "$wt_dir/$path" 2>/dev/null || return 1; done < <(git -C "$wt_dir" status --porcelain --untracked-files=all --ignored=traditional); }\n`;
}
export function renderMillOwnedGitignore(): string {
  return MILL_OWNED_PATHS.filter(e => e.gitignore).map(e => e.pattern.replace(/\*\*$/, '')).join('\n') + '\n';
}
export function updateMillOwnedGeneratedFiles(repoDir: string): void {
  writeFileSync(join(repoDir, 'shared/lib/mill-owned-paths.sh'), renderMillOwnedShell()); // install-paths: allow generated Bash twin
  const file = join(repoDir, '.gitignore');
  const source = readFileSync(file, 'utf8');
  const block = `# BEGIN GENERATED MILL-OWNED PATHS\n${renderMillOwnedGitignore()}# END GENERATED MILL-OWNED PATHS`;
  const next = /# BEGIN GENERATED MILL-OWNED PATHS[\s\S]*?# END GENERATED MILL-OWNED PATHS/.test(source)
    ? source.replace(/# BEGIN GENERATED MILL-OWNED PATHS[\s\S]*?# END GENERATED MILL-OWNED PATHS/, block)
    : `${source.trimEnd()}\n\n${block}\n`;
  writeFileSync(file, next);
}
