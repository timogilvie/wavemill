#!/usr/bin/env -S npx tsx
/**
 * behind-base — thin CLI over the one behind-base decision (HOK-3796).
 *   --all-open        every open task PR (PR cache first; one live list on a miss)
 *   --pr <n>          one open task PR
 *   --worktree <dir> --base <ref>   the worktree HEAD against its base (shell callers; read-only, never fetches)
 *   --refresh         refresh behind PRs through updateBranchWithBase (needs --state-dir)
 * Writes nothing without --refresh. One `[behind-base] ...` line per PR.
 */
import { join, resolve } from 'node:path';
import { runTool } from '../shared/lib/tool-runner.ts';
import { decideBehindBase } from '../shared/lib/promotion-controller.ts';
import { readWorkflowState } from '../shared/lib/workflow-state.ts';
import {
  collectBehindBaseTargets,
  formatBehindBaseLine,
  loadOpenPrRows,
  runBehindBaseSweep,
} from '../shared/lib/behind-base-sweep.ts';
import { execShellCommand } from '../shared/lib/shell-utils.ts';

runTool({
  name: 'behind-base',
  description: 'Does an open task PR contain its base? Optionally refresh it (HOK-3796)',
  options: {
    'repo-dir': { type: 'string', description: 'Mill repo (default: cwd)' },
    'state-file': { type: 'string', description: 'workflow-state.json (default: <repo>/.wavemill/workflow-state.json)' },
    // Required-with-refresh presence gate only: each target's own stateDir (collectBehindBaseTargets)
    // is what reaches updateBranchWithBase/stageAgentInFlight, not this flag's value.
    'state-dir': { type: 'string', description: 'Mill state dir; required with --refresh (presence-checked only; per-PR state dirs are derived internally)' },
    pr: { type: 'string', description: 'Evaluate one PR number' },
    'all-open': { type: 'boolean', description: 'Evaluate every open task PR', default: false },
    worktree: { type: 'string', description: 'Evaluate this worktree HEAD (with --base)' },
    base: { type: 'string', description: 'Base branch for --worktree' },
    refresh: { type: 'boolean', description: 'Refresh behind PRs via updateBranchWithBase', default: false },
    json: { type: 'boolean', description: 'Emit JSON instead of log lines', default: false },
  },
  examples: ['tools/behind-base.ts --all-open --json', 'tools/behind-base.ts --all-open --refresh --state-dir .wavemill/state'],
  async run({ args }) {
    const fail = (message: string): never => { console.error(message); process.exit(2); };
    const prArg = args.pr as string | undefined;
    if (prArg !== undefined && !/^[1-9][0-9]*$/.test(prArg)) fail('invalid --pr: expected a PR number');
    if (args.refresh && !args['state-dir']) fail('--refresh requires --state-dir');
    const repoDir = resolve((args['repo-dir'] as string | undefined) ?? process.cwd());

    if (args.worktree) {
      if (!args.base) fail('--worktree requires --base');
      const worktree = args.worktree as string;
      const head = String(execShellCommand('git rev-parse HEAD', { encoding: 'utf-8', cwd: worktree })).trim();
      const decision = await decideBehindBase({ repoDir: worktree, headSha: head, baseRef: args.base as string, skipFetch: true });
      console.log(JSON.stringify(decision));
      return;
    }
    if (!args['all-open'] && prArg === undefined) fail('one of --all-open, --pr or --worktree is required');

    const stateFile = (args['state-file'] as string | undefined) ?? join(repoDir, '.wavemill', 'workflow-state.json');
    let targets = collectBehindBaseTargets(readWorkflowState(stateFile), loadOpenPrRows(repoDir), repoDir);
    if (prArg !== undefined) targets = targets.filter((target) => target.pr === Number(prArg));
    const lines = await runBehindBaseSweep({ repoDir, stateFile, refresh: args.refresh === true, targets });
    for (const line of lines) console.log(args.json ? JSON.stringify(line) : formatBehindBaseLine(line));
  },
});
