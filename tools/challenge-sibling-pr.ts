#!/usr/bin/env -S npx tsx
/**
 * HOK-3537: shell bridge to the one challenge sibling-PR lookup
 * (`shared/lib/challenge-sibling.ts`). `get_challenge_sibling_pr` in
 * `wavemill-common.sh` calls this so the terminal reconciler, startup
 * preflight and the monitor's closed-PR dispatch read the sibling's PR from
 * the same chain as the cleanup decider — live row, terminal history,
 * tombstones, pair history — and still find it after the sibling's row was
 * reaped.
 *
 * Prints the sibling PR number and exits 0, or prints nothing and exits 1
 * when no sibling PR is known. Offline by default: the `gh pr list` fallback
 * for inferred identities runs only with --allow-gh, so the monitor pass
 * never pays a network round-trip for this read.
 */
import { execFileSync } from 'node:child_process';

import { lookupChallengeSiblingPr } from '../shared/lib/challenge-sibling.ts';
import { readWorkflowState } from '../shared/lib/workflow-state.ts';
import { runTool, resolveRepoDir } from '../shared/lib/tool-runner.ts';

runTool({
  name: 'challenge-sibling-pr',
  description: "Print a challenge arm's sibling PR number (exit 1 when none is known)",
  options: {
    issue: { type: 'string', description: 'Asking task id (e.g. HOK-3537 or HOK-3537_c)' },
    'state-file': { type: 'string', description: 'Workflow state file path' },
    'repo-dir': { type: 'string', description: 'Repository directory (gh fallback cwd)' },
    'allow-gh': { type: 'boolean', description: 'Allow the gh pr list fallback for inferred identities' },
  },
  examples: [
    'npx tsx tools/challenge-sibling-pr.ts --issue HOK-3537_c --state-file .wavemill/workflow-state.json',
  ],
  run({ args }) {
    const issue = args.issue ?? '';
    const stateFile = args['state-file'] ?? '';
    if (!issue || !stateFile) {
      throw new Error('--issue and --state-file are required');
    }
    const state = readWorkflowState(stateFile, { onInvalid: () => {} });
    const repoDir = resolveRepoDir(args['repo-dir']);
    const gh = args['allow-gh']
      ? (ghArgs: string[], cwd: string) => execFileSync('gh', ghArgs, { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 15_000 })
      : undefined;
    const { pr } = state ? lookupChallengeSiblingPr(state, issue, { repoDir, gh }) : { pr: '' };
    if (!pr) process.exit(1);
    console.log(pr);
  },
});
