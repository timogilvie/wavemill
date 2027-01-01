/** Reads Rework Risk's versioned GitHub Check and selects the journey coverage for CI. */
import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

const HOKUSAI_APP_ID = 6256934;
const SCHEMA = 'hokusai.rework-risk.ci/v1';
const WAIT_MS = 90_000;
const POLL_MS = 10_000;
// While journeys are paused, auto/integration still gets a full run at least this often.
const CHECKPOINT_MERGES = 10;
const CHECKPOINT_MS = 24 * 60 * 60 * 1000;

type Risk = 'high' | 'low' | 'unavailable';
type Coverage = 'full' | 'focused' | 'none';
type Subject = { repo: string; repoId: string; pr: number; headSha: string };
type CheckRun = {
  id?: number;
  started_at?: string | null;
  name?: string;
  app?: { id?: number } | null;
  head_sha?: string;
  status?: string;
  conclusion?: string | null;
  output?: { text?: string | null };
};

export function readRisk(checks: CheckRun[], subject: Subject): Risk | null {
  const signals = checks.flatMap((check) => {
    if (check.name !== 'Rework Risk' || check.app?.id !== HOKUSAI_APP_ID || check.head_sha !== subject.headSha
      || check.status !== 'completed' || check.conclusion !== 'neutral') return [];
    const text = check.output?.text?.match(/^```json\r?\n([\s\S]+)\r?\n```$/)?.[1];
    if (!text) return [];
    try {
      const signal = JSON.parse(text);
      return signal?.schema === SCHEMA && signal.repository_id === subject.repoId
        && signal.pr_number === subject.pr && signal.head_sha === subject.headSha ? [signal] : [];
    } catch {
      return [];
    }
  });
  if (signals.length === 0) return null;
  if (signals.length !== 1) return 'unavailable';
  const signal = signals[0];
  if (signal.status !== 'scored' || !Number.isFinite(signal.probability) || signal.probability < 0 || signal.probability > 1
    || typeof signal.model_version !== 'string' || !signal.model_version.trim()) return 'unavailable';
  if (signal.risk_band === 'top_decile') return 'high';
  return signal.risk_band === 'below_top_decile' ? 'low' : 'unavailable';
}

type FullRun = { result: 'passed' | 'failed' | 'pending'; startedAt: number };

/** The latest full journey run on a commit, or null when its journeys were skipped. */
export function readFullRun(checks: CheckRun[]): FullRun | null {
  const latest = new Map<string, CheckRun>();
  for (const check of checks) {
    if (!/^Golden Journey \(shard \d+\/\d+\)$/.test(check.name ?? '') || check.conclusion === 'skipped') continue;
    const seen = latest.get(check.name!);
    if (!seen || (check.id ?? 0) > (seen.id ?? 0)) latest.set(check.name!, check);
  }
  const shards = [...latest.values()];
  if (shards.length === 0) return null;
  const startedAt = Math.min(...shards.map((shard) => Date.parse(shard.started_at ?? '')));
  if (shards.some((shard) => shard.status === 'completed' && shard.conclusion !== 'success')) return { result: 'failed', startedAt };
  return { result: shards.every((shard) => shard.status === 'completed') ? 'passed' : 'pending', startedAt };
}

/**
 * Why this push to auto/integration needs a full run while journeys are paused, or null.
 * A skipped run reports success, so a failed checkpoint repeats on each merge until one passes.
 * `earlier` lists commits from the newest to the oldest. An unreadable history runs the suite.
 */
export async function checkpointReason(
  earlier: string[], checksFor: (sha: string) => Promise<CheckRun[]>, now: number,
): Promise<string | null> {
  try {
    for (const sha of earlier.slice(0, CHECKPOINT_MERGES - 1)) {
      const run = readFullRun(await checksFor(sha));
      if (!run) continue;
      if (run.result === 'failed') return `the last full run failed, at ${sha.slice(0, 8)}`;
      // A missing start time is NaN, which must count as due.
      return now - run.startedAt < CHECKPOINT_MS ? null : 'the last full run started over 24 hours ago';
    }
  } catch {
    return 'could not read the last full run';
  }
  return `no full run in the last ${CHECKPOINT_MERGES - 1} merges`;
}

export function chooseCoverage({
  fullByEvent, legacyFull, eligible, critical, docsOnly, complete, mode, risk, pausable = false, checkpoint = null,
}: {
  fullByEvent: boolean;
  legacyFull: boolean;
  eligible: boolean;
  critical: boolean;
  docsOnly: boolean;
  complete: boolean;
  mode: string;
  risk: Risk;
  pausable?: boolean;
  checkpoint?: string | null;
}): { coverage: Coverage; candidate: Coverage; reason: string } {
  const unchanged = (coverage: Coverage, reason: string) => ({ coverage, candidate: coverage, reason });
  const legacy = legacyFull ? 'full' : 'none';
  if (fullByEvent) return unchanged('full', 'full suite for this event');
  if (mode === 'paused' && pausable) {
    return checkpoint ? unchanged('full', `checkpoint while journeys are paused: ${checkpoint}`)
      : unchanged('none', 'journeys are paused and no checkpoint is due');
  }
  if (!eligible || !['shadow', 'focused'].includes(mode)) return unchanged(legacy, 'existing path policy');
  if (critical) return unchanged('full', 'critical paths changed');
  if (docsOnly) return unchanged(legacy, 'documentation-only PR');
  if (!complete) return unchanged(legacy, 'changed file list is incomplete');
  if (risk === 'high') return unchanged('full', 'high risk for this commit');
  if (risk === 'unavailable') return unchanged(legacy, 'no usable risk signal for this commit');
  if (!legacyFull) return unchanged('none', 'low risk and journeys are outside the changed paths');
  if (mode === 'shadow') return { coverage: 'full', candidate: 'focused', reason: 'low risk with focused coverage in shadow mode' };
  return unchanged('focused', 'low risk for this commit');
}

export function focusedJourneys(changed: string[]): string[] {
  const names = changed.flatMap((path) => {
    const match = /^tests\/journeys\/([a-zA-Z0-9][\w-]*)\.journey\.sh$/.exec(path);
    return match && match[1] ? [match[1]] : [];
  });
  return [...new Set(['happy-path', ...names])];
}

async function waitForRisk(subject: Subject, token: string | undefined): Promise<Risk> {
  if (!token || !/^[\w.-]+\/[\w.-]+$/.test(subject.repo) || !/^[0-9a-f]{40}$/.test(subject.headSha)) return 'unavailable';
  const query = new URLSearchParams({ check_name: 'Rework Risk', app_id: String(HOKUSAI_APP_ID), filter: 'all', per_page: '100' });
  const api = process.env.GITHUB_API_URL || 'https://api.github.com';
  const url = `${api}/repos/${subject.repo}/commits/${subject.headSha}/check-runs?${query}`;
  const deadline = Date.now() + WAIT_MS;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url, {
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' },
        signal: AbortSignal.timeout(Math.min(POLL_MS, Math.max(1, deadline - Date.now()))),
      });
      if (response.status === 401 || response.status === 403 || response.status === 429) return 'unavailable';
      if (response.ok) {
        const result = await response.json();
        if (result.total_count > 100 || !Array.isArray(result.check_runs)) return 'unavailable';
        const risk = readRisk(result.check_runs, subject);
        if (risk) return risk;
      }
    } catch {
      // A transient API failure has the same deadline and fallback as a late Check.
    }
    const remaining = deadline - Date.now();
    if (remaining > 0) await delay(Math.min(POLL_MS, remaining));
  }
  return 'unavailable';
}

async function checkRuns(repo: string, sha: string, token: string | undefined): Promise<CheckRun[]> {
  const api = process.env.GITHUB_API_URL || 'https://api.github.com';
  const checks: CheckRun[] = [];
  for (let page = 1; ; page += 1) {
    const response = await fetch(`${api}/repos/${repo}/commits/${sha}/check-runs?filter=latest&per_page=100&page=${page}`, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' },
      signal: AbortSignal.timeout(POLL_MS),
    });
    if (!response.ok) throw new Error(`check runs for ${sha}: HTTP ${response.status}`);
    const result = await response.json();
    checks.push(...result.check_runs);
    if (result.check_runs.length === 0 || checks.length >= result.total_count) return checks;
  }
}

async function main(env: NodeJS.ProcessEnv) {
  const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH!, 'utf8'));
  const pull = event.pull_request;
  const mode = env.REWORK_RISK_JOURNEYS_MODE || 'shadow';
  const fullByEvent = ['schedule', 'workflow_dispatch', 'merge_group'].includes(env.GITHUB_EVENT_NAME ?? '')
    || (env.GITHUB_EVENT_NAME === 'push' && env.GITHUB_REF === 'refs/heads/main')
    || (pull?.head.ref === 'auto/integration' && pull?.base.ref === 'main');
  const eligible = env.GITHUB_EVENT_NAME === 'pull_request' && pull?.base.ref === 'auto/integration' && !pull.draft;
  const integrationPush = env.GITHUB_EVENT_NAME === 'push' && env.GITHUB_REF === 'refs/heads/auto/integration';
  // PRs into main keep their journeys. Every other PR reaches main through auto/integration.
  const pausable = integrationPush || (env.GITHUB_EVENT_NAME === 'pull_request' && pull?.base.ref !== 'main');
  const critical = env.CRITICAL_PATHS === 'true';
  const fileCount = Number(env.CHANGED_FILE_COUNT);
  const complete = Number.isInteger(fileCount) && fileCount > 0 && fileCount < 3000
    && (typeof pull?.changed_files !== 'number' || pull.changed_files === fileCount);
  const docsOnly = complete && fileCount === Number(env.DOC_FILE_COUNT);
  const subject = { repo: env.GITHUB_REPOSITORY!, repoId: String(event.repository?.id), pr: pull?.number, headSha: pull?.head.sha };
  const needsRisk = eligible && ['shadow', 'focused'].includes(mode) && !critical && complete && !docsOnly;
  const risk = needsRisk ? await waitForRisk(subject, env.GH_TOKEN) : 'unavailable';
  let checkpoint: string | null = null;
  if (mode === 'paused' && integrationPush) {
    const earlier = execFileSync('git', ['rev-list', '--first-parent', `--max-count=${CHECKPOINT_MERGES}`, 'HEAD'], { encoding: 'utf8' })
      .trim().split('\n').slice(1);
    checkpoint = await checkpointReason(earlier, (sha) => checkRuns(subject.repo, sha, env.GH_TOKEN), Date.now());
  }
  const decision = chooseCoverage({ pausable, checkpoint, fullByEvent, legacyFull: env.JOURNEY_PATHS === 'true', eligible, critical, docsOnly, complete, mode, risk });
  const paths = JSON.parse(env.CHANGED_JOURNEYS || '[]') as string[];
  const journeys = focusedJourneys(paths);
  appendFileSync(env.GITHUB_OUTPUT!, `coverage=${decision.coverage}\ncandidate=${decision.candidate}\njourneys=${JSON.stringify(journeys)}\n`);
  const focused = decision.candidate === 'focused' ? `\n- Focused journeys: ${journeys.join(', ')}\n` : '';
  const head = pull?.head.sha ? `- PR head: \`${pull.head.sha}\`\n` : '';
  appendFileSync(env.GITHUB_STEP_SUMMARY!, `### Golden Journeys policy\n\n- Run: **${decision.coverage}**\n- Candidate: **${decision.candidate}**\n- Reason: ${decision.reason}\n${head}${focused}`);
}

if (process.argv[1] && import.meta.url === new URL(process.argv[1], 'file:').href) {
  await main(process.env);
}
