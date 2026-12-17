#!/usr/bin/env -S npx tsx
/**
 * settle-stage-exit — thin CLI over `settleStageExit` (HOK-3602).
 *
 * Runs the one settle step at every stage exit: reconciles local git state with
 * the last published head before `publishStageHead` runs. Called by the monitor
 * via `settle_stage_exit` in wavemill-common.sh.
 *
 * Emits one JSON object on stdout and exits:
 *   0  — settled | applied | archived  (publishStageHead can proceed)
 *   2  — relaunch-agent                (relaunch the coder to commit leftovers)
 *   10 — conflict                      (conflict-shaped; flows to base-merge path)
 *   1  — failed                        (unexpected error)
 */
import { runTool } from '../shared/lib/tool-runner.ts';
import { settleStageExit } from '../shared/lib/stage-exit-settle.ts';
import type { HeadMoveKind, HeadMoveStage } from '../shared/lib/head-move-record.ts';
import type { AgentAdapter, StageOutcome } from '../shared/lib/stage-exit-settle.ts';

const STAGES = new Set(['planning', 'coding', 'review', 'ready', 'tend']);
const KINDS = new Set(['coding', 'review-fix', 'remediation', 'conflict', 'base-merge', 'rebase']);
const OUTCOMES = new Set(['success', 'give-up', 'failure', 'refusal']);
const ADAPTERS = new Set(['claude', 'codex', 'native']);

const EXIT_CODE_BY_STATUS: Record<string, number> = {
  settled: 0,
  applied: 0,
  archived: 0,
  'relaunch-agent': 2,
  conflict: 10,
  failed: 1,
};

runTool({
  name: 'settle-stage-exit',
  description: 'Settle a stage exit: reconcile git state with the published head (HOK-3602)',
  options: {
    worktree: { type: 'string', description: 'Path to the task worktree' },
    'state-dir': { type: 'string', description: 'Task state dir' },
    'repo-dir': { type: 'string', description: 'Repository root (for archiving)' },
    issue: { type: 'string', description: 'Linear issue id (e.g. HOK-3602)' },
    slug: { type: 'string', description: 'Task slug (basename of state dir)' },
    branch: { type: 'string', description: 'Branch name (no refs/heads/ prefix)' },
    'base-branch': { type: 'string', description: 'Base branch (default: auto/integration)' },
    stage: { type: 'string', description: 'Stage exiting: coding|review|ready|tend' },
    kind: { type: 'string', description: 'Head-move kind: coding|review-fix|remediation|conflict|base-merge|rebase' },
    'stage-outcome': { type: 'string', description: 'How the stage ended: success|give-up|failure|refusal' },
    'agent-adapter': { type: 'string', description: 'Which adapter ran the stage: claude|codex|native' },
    'force-archive-leftovers': { type: 'boolean', description: 'Skip the retry-bucket check and archive leftovers immediately (used when a relaunch failed)' },
  },
  examples: [
    'npx tsx tools/settle-stage-exit.ts --worktree ./wt --state-dir ./state --repo-dir . --issue HOK-1 --slug my-task --branch task/my-task --stage coding --kind coding --stage-outcome success --agent-adapter claude',
  ],
  async run({ args }) {
    const worktree = args.worktree as string | undefined;
    const stateDir = args['state-dir'] as string | undefined;
    const repoDir = (args['repo-dir'] as string | undefined) ?? worktree;
    const issue = args.issue as string | undefined;
    const slug = args.slug as string | undefined;
    const branch = args.branch as string | undefined;
    const baseBranch = (args['base-branch'] as string | undefined) ?? 'auto/integration';
    const stage = args.stage as string | undefined;
    const kind = args.kind as string | undefined;
    const stageOutcome = (args['stage-outcome'] as string | undefined) ?? 'success';
    const agentAdapter = (args['agent-adapter'] as string | undefined) ?? 'claude';
    const forceArchiveLeftovers = (args['force-archive-leftovers'] as boolean | undefined) ?? false;

    if (!worktree || !stateDir || !issue || !slug || !branch || !stage || !kind) {
      console.error('Error: --worktree, --state-dir, --issue, --slug, --branch, --stage, and --kind are all required');
      process.exit(1);
    }
    if (!STAGES.has(stage) || !KINDS.has(kind)) {
      console.error(`Error: invalid --stage/--kind (${stage}/${kind})`);
      process.exit(1);
    }
    if (!OUTCOMES.has(stageOutcome)) {
      console.error(`Error: invalid --stage-outcome (${stageOutcome})`);
      process.exit(1);
    }
    if (!ADAPTERS.has(agentAdapter)) {
      console.error(`Error: invalid --agent-adapter (${agentAdapter})`);
      process.exit(1);
    }

    const result = settleStageExit({
      worktreeDir: worktree,
      stateDir,
      repoDir: repoDir!,
      issue,
      slug,
      branch,
      baseBranch,
      stage: stage as HeadMoveStage,
      kind: kind as HeadMoveKind,
      stageOutcome: stageOutcome as StageOutcome,
      agentAdapter: agentAdapter as AgentAdapter,
      forceArchiveLeftovers,
    });

    const exitCode = EXIT_CODE_BY_STATUS[result.status] ?? 1;
    console.log(JSON.stringify({
      ok: exitCode === 0 || exitCode === 2,
      status: result.status,
      publishableSha: result.publishableSha ?? null,
      conflictPaths: result.conflictPaths ?? null,
      archivePath: result.archivePath ?? null,
      leftoverPaths: result.leftoverPaths ?? null,
      detail: result.detail ?? null,
    }));
    process.exit(exitCode);
  },
});
