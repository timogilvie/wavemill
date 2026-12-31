/**
 * Per-pass behind-base sweep (HOK-3796). Evaluates `decideBehindBase` for every
 * open task PR — whatever its phase, label or needs-user state — and, when
 * asked, refreshes a behind PR through `refreshIfBehind`. The ancestry decision
 * itself lives in `promotion-controller.ts`; this module only gathers targets.
 */
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { errorMessage } from './error-utils.ts';
import { escapeShellArg, execShellCommand } from './shell-utils.ts';
import { readSessionPrCache, type CachedPullRequest } from './session-gh-cache.ts';
import { parseTaskId } from './task-identity.ts';
import { workflowTaskEntries, type WorkflowState } from './workflow-state.ts';
import {
  decideBehindBase,
  isMergeReadyHead,
  refreshIfBehind,
  type BehindBaseVerdict,
  type RefreshIfBehindResult,
} from './promotion-controller.ts';

export interface BehindBaseTarget {
  pr: number;
  issue: string;
  branch: string;
  baseRef: string;
  headSha: string;
  worktree: string;
  stateDir: string;
  phase: string;
}

export interface BehindBaseLine {
  pr: number;
  issue: string;
  verdict: BehindBaseVerdict | 'unknown';
  outcome: RefreshIfBehindResult['outcome'];
  reason: string;
  headSha: string;
  baseSha: string | null;
  newHeadSha?: string;
  /** `isMergeReadyHead` at the PR's current head: only a current `contains-base` is ready. */
  mergeReady: boolean;
}

export function formatBehindBaseLine(line: BehindBaseLine): string {
  return `[behind-base] pr=${line.pr} issue=${line.issue} verdict=${line.verdict} outcome=${line.outcome} reason=${line.reason}`
    + `${line.newHeadSha ? ` newHead=${line.newHeadSha}` : ''}`;
}

type ShellFn = (cmd: string, opts: { encoding: 'utf-8'; cwd: string }) => string;
const defaultShell: ShellFn = (cmd, opts) => String(execShellCommand(cmd, opts));

/** Open PR rows: the per-pass cache first, one live `gh pr list` only on a miss. */
export function loadOpenPrRows(repoDir: string, shell: ShellFn = defaultShell): CachedPullRequest[] {
  const cached = readSessionPrCache();
  if (cached) return cached;
  const raw = shell(
    'gh pr list --state open --limit 200 --json number,headRefName,headRefOid,baseRefName,state',
    { encoding: 'utf-8', cwd: repoDir },
  );
  const parsed = JSON.parse(raw) as unknown;
  return Array.isArray(parsed) ? (parsed as CachedPullRequest[]) : [];
}

/** Task PRs: a workflow-state task whose recorded PR (or branch) matches an open PR row. */
export function collectBehindBaseTargets(state: WorkflowState | null, rows: CachedPullRequest[], repoDir: string): BehindBaseTarget[] {
  const targets: BehindBaseTarget[] = [];
  const seen = new Set<number>();
  for (const [taskId, task] of workflowTaskEntries(state)) {
    const taskPr = Number(task.pr);
    const row = rows.find((candidate) => (Number.isInteger(taskPr) && taskPr > 0
      ? candidate.number === taskPr
      : !!task.branch && candidate.headRefName === task.branch));
    if (!row || seen.has(row.number)) continue;
    if (row.state && row.state.toUpperCase() !== 'OPEN') continue;
    if (!row.headRefOid || !row.baseRefName) continue;
    const worktree = task.worktree ? resolve(repoDir, task.worktree) : '';
    const slug = task.slug ?? '';
    const stateDir = [join(worktree, 'features', slug), join(worktree, 'bugs', slug)]
      .find((dir) => existsSync(dir)) ?? join(worktree, 'features', slug);
    seen.add(row.number);
    targets.push({
      pr: row.number,
      issue: parseTaskId(taskId)?.taskId ?? taskId,
      branch: row.headRefName ?? task.branch ?? '',
      baseRef: row.baseRefName,
      headSha: row.headRefOid,
      worktree,
      stateDir,
      phase: task.phase ?? '',
    });
  }
  return targets;
}

const STAGE_BY_PHASE: Record<string, string> = { planning: 'planning', coding: 'coding', review: 'review' };

/** True once GitHub reports the PR itself (not just its cached row) as no longer open. */
function prClosed(pr: number, repoDir: string, shell: ShellFn): boolean {
  try {
    const state = shell(`gh pr view ${pr} --json state -q .state`, { encoding: 'utf-8', cwd: repoDir }).trim();
    return state.length > 0 && state.toUpperCase() !== 'OPEN';
  } catch {
    // A read failure is not evidence the PR closed; let the refresh attempt itself fail if it did.
    return false;
  }
}

/** In-flight through the one disposition tool; an unreadable probe counts as in flight. */
function stageAgentInFlight(target: BehindBaseTarget, stateFile: string): boolean {
  const tool = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'tools', 'stage-agent-disposition.ts');
  try {
    const out = execFileSync('node', [
      '--experimental-strip-types', '--no-warnings', tool,
      `--issue=${target.issue}`, `--state-dir=${target.stateDir}`, `--worktree=${target.worktree}`,
      `--stage=${STAGE_BY_PHASE[target.phase] ?? 'ready-remediation'}`, '--state-file', stateFile,
    ], { encoding: 'utf-8', timeout: 20_000, stdio: ['ignore', 'pipe', 'ignore'] });
    return (JSON.parse(out) as { kind?: string }).kind === 'in-flight';
  } catch {
    return true;
  }
}

export interface SweepOptions {
  repoDir: string;
  stateFile: string;
  refresh: boolean;
  targets: BehindBaseTarget[];
  shell?: ShellFn;
  agentInFlight?: (target: BehindBaseTarget) => boolean;
  /** Live re-check of a `behind` target right before refresh; overridable in tests. */
  isPrClosed?: (target: BehindBaseTarget) => boolean;
}

/** One base fetch for the whole sweep; every PR shares it. */
export async function runBehindBaseSweep(opts: SweepOptions): Promise<BehindBaseLine[]> {
  const shell = opts.shell ?? defaultShell;
  const fetchFailed = new Set<string>();
  for (const base of new Set(opts.targets.map((target) => target.baseRef))) {
    try {
      shell(`git fetch --quiet origin ${escapeShellArg(base)}`, { encoding: 'utf-8', cwd: opts.repoDir });
    } catch {
      fetchFailed.add(base);
    }
  }
  const branches = [...new Set(opts.targets.map((target) => target.branch).filter(Boolean))];
  if (branches.length > 0) {
    try {
      shell(`git fetch --quiet origin ${branches.map(escapeShellArg).join(' ')}`, { encoding: 'utf-8', cwd: opts.repoDir });
    } catch {
      // Best-effort: a PR whose head is not local reads `unknown`.
    }
  }

  const lines: BehindBaseLine[] = [];
  for (const target of opts.targets) {
    const base = { pr: target.pr, issue: target.issue, headSha: target.headSha };
    if (fetchFailed.has(target.baseRef)) {
      lines.push({ ...base, verdict: 'unknown', outcome: 'noop', reason: 'fetch-failed', baseSha: null, mergeReady: false });
      continue;
    }
    try {
      const input = { repoDir: opts.repoDir, headSha: target.headSha, baseRef: target.baseRef, git: shell, skipFetch: true };
      const decision = await decideBehindBase(input);
      if (decision.verdict !== 'behind' || !opts.refresh) {
        const reason = decision.verdict === 'behind' ? 'refresh-not-requested' : decision.reason;
        lines.push({ ...base, verdict: decision.verdict, outcome: 'noop', reason, baseSha: decision.baseSha, mergeReady: isMergeReadyHead(decision, target.headSha) });
        continue;
      }
      // The PR was open when listed (collectBehindBaseTargets); re-check right
      // before touching it, since it can close during the sweep (plan edge case).
      if ((opts.isPrClosed ?? ((t) => prClosed(t.pr, opts.repoDir, shell)))(target)) {
        lines.push({ ...base, verdict: 'behind', outcome: 'noop', reason: 'pr-closed', baseSha: decision.baseSha, mergeReady: false });
        continue;
      }
      const result = await refreshIfBehind({
        ...input,
        decision,
        repoDir: target.worktree,
        branch: target.branch,
        stateDir: target.stateDir,
        issue: target.issue,
        agentInFlight: () => (opts.agentInFlight ?? ((t) => stageAgentInFlight(t, opts.stateFile)))(target),
      });
      lines.push({
        ...base, verdict: 'behind', outcome: result.outcome, reason: result.reason,
        baseSha: decision.baseSha, newHeadSha: result.newHeadSha, mergeReady: false,
      });
    } catch (error) {
      lines.push({ ...base, verdict: 'unknown', outcome: 'noop', reason: `error:${errorMessage(error).slice(0, 80)}`, baseSha: null, mergeReady: false });
    }
  }
  return lines;
}
