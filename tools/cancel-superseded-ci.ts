/**
 * Reclaim runners when GitHub's per-PR concurrency cancellation stalls.
 * Dry run by default. Only CI runs proven superseded on the specified PR
 * are eligible.
 */
import { setTimeout as delay } from 'node:timers/promises';
import { runTool } from '../shared/lib/tool-runner.ts';
import { execArgvCommand } from '../shared/lib/shell-utils.ts';

interface PullRequest {
  state: string;
  head: { sha: string; ref: string; repo: { full_name: string } | null };
}

interface WorkflowRun {
  id: number;
  path: string;
  event: string;
  status: string;
  conclusion: string | null;
  head_branch: string;
  head_repository: { full_name: string } | null;
  head_sha: string;
  created_at: string;
  pull_requests: Array<{ number: number }>;
}

function ghApi(endpoint: string, method = 'GET'): string {
  const result = execArgvCommand('gh', ['api', '--method', method, endpoint], {
    encoding: 'utf8',
    timeout: 15_000,
  });
  if (result.exitCode !== 0) {
    throw new Error(`GitHub ${method} ${endpoint}: ${result.stderr.trim() || result.exitCode}`);
  }
  return result.stdout;
}

function isPrCi(run: WorkflowRun, pr: number, head: PullRequest['head']): boolean {
  return run.event === 'pull_request'
    && run.path.split('@', 1)[0] === '.github/workflows/ci.yml'
    && run.head_branch === head.ref
    && run.head_repository?.full_name.toLowerCase() === head.repo?.full_name.toLowerCase()
    && run.pull_requests.every(({ number }) => number === pr);
}

runTool({
  name: 'cancel-superseded-ci',
  description: 'Cancel one obsolete CI run after verifying its replacement on the same pull request',
  options: {
    repo: { type: 'string', description: 'GitHub repository as owner/name' },
    pr: { type: 'string', description: 'Pull request number' },
    run: { type: 'string', description: 'Obsolete CI run ID' },
    apply: { type: 'boolean', description: 'Cancel the eligible run (otherwise report only)' },
  },
  async run({ args }) {
    const { repo, pr, run, apply } = args;
    if (!repo || !/^[\w-]+\/[\w.-]+$/.test(repo) || !/^[1-9]\d*$/.test(pr ?? '') || !/^[1-9]\d*$/.test(run ?? '')) {
      throw new Error('provide --repo owner/name, --pr NUMBER and --run ID');
    }
    const base = `repos/${repo}`;
    const runEndpoint = `${base}/actions/runs/${run}`;
    const readPr = (): PullRequest => JSON.parse(ghApi(`${base}/pulls/${pr}`));
    const head = readPr();
    const stale: WorkflowRun = JSON.parse(ghApi(runEndpoint));
    if (head.state !== 'open' || head.head.repo?.full_name.toLowerCase() !== repo.toLowerCase()
      || !isPrCi(stale, Number(pr), head.head) || stale.head_sha === head.head.sha
      || !['queued', 'in_progress'].includes(stale.status)) {
      throw new Error('run is not an active superseded CI run for this open same-repository PR');
    }
    const query = new URLSearchParams({ event: 'pull_request', branch: head.head.ref, head_sha: head.head.sha });
    const { workflow_runs }: { workflow_runs: WorkflowRun[] } = JSON.parse(
      ghApi(`${base}/actions/workflows/ci.yml/runs?${query}`),
    );
    const replacement = workflow_runs.find((candidate) =>
      isPrCi(candidate, Number(pr), head.head) && candidate.pull_requests.length > 0
      && candidate.head_sha === head.head.sha
      && Date.parse(candidate.created_at) > Date.parse(stale.created_at)
      && candidate.conclusion !== 'cancelled'
    );
    if (!replacement) throw new Error('no newer CI run on the current PR head');
    // The Actions API can drop the PR link from an old head. In that case
    // require the same source branch and a proven fast-forward to the head
    // of the explicitly linked replacement run.
    if (stale.pull_requests.length === 0) {
      const { status } = JSON.parse(ghApi(`${base}/compare/${stale.head_sha}...${head.head.sha}`));
      if (status !== 'ahead') throw new Error('unlinked run is not an ancestor of the current PR head');
    }
    console.log(`Run ${run} (${stale.head_sha}) was superseded by ${replacement.id} (${head.head.sha})`);
    if (!apply) return;

    function verifyHead() {
      const live = readPr();
      if (live.state !== 'open' || live.head.sha !== head.head.sha) {
        throw new Error('PR head or state changed during verification');
      }
    }
    verifyHead();
    ghApi(`${runEndpoint}/cancel`, 'POST');
    for (let check = 0; check < 6; check++) {
      await delay(5_000);
      const liveRun: WorkflowRun = JSON.parse(ghApi(runEndpoint));
      if (liveRun.status === 'completed') {
        console.log(`Run ${run} completed with ${liveRun.conclusion}`);
        return;
      }
    }
    verifyHead();
    ghApi(`${runEndpoint}/force-cancel`, 'POST');
    console.log(`GitHub accepted force-cancel for run ${run}`);
  },
});
