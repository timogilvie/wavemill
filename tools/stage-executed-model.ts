#!/usr/bin/env -S npx tsx
/**
 * stage-executed-model — resolve the executed-model identity for a
 * (feature-dir, stage) pair through the HOK-3498 resolver.
 *
 * HOK-3531: the voluntary-stop stamp calls this to attach
 * `executionEvidence` to a settled-without-result record. The tool is a
 * thin wrapper over `resolveStageExecutedModel`: the resolver's rules
 * (ownership + session telemetry, no launch-intent fabrication) are
 * respected unchanged. On a direct resolve the tool prints one JSON line
 * `{"source":"<evidenceSource>","model":"<executedModel>"}`; on anything
 * else (`missing` / `contradicted` / no ownership) it exits non-zero with
 * no stdout, so the caller's attribution falls back to the policy default
 * (`unattributed`).
 */
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { readStageResultSync, type StageName } from '../shared/lib/stage-result.ts';
import { resolveStageExecutedModel } from '../shared/lib/executed-model-resolver.ts';
import { type OwnershipStage } from '../shared/lib/session-ownership.ts';
import { runTool } from '../shared/lib/tool-runner.ts';

const OWNERSHIP_STAGE_NAMES: ReadonlySet<string> = new Set(['planning', 'coding', 'review']);

function gitRevParse(cwd: string, arg: string): string | null {
  try {
    const out = execFileSync('git', ['-C', cwd, 'rev-parse', arg], {
      stdio: ['ignore', 'pipe', 'ignore'],
      encoding: 'utf8',
    }).trim();
    return out.length > 0 ? out : null;
  } catch {
    return null;
  }
}

runTool({
  name: 'stage-executed-model',
  description: 'Resolve the executed-model identity for a (feature-dir, stage) pair (HOK-3498/HOK-3531).',
  options: {
    'feature-dir': { type: 'string', description: 'Feature directory holding .session-ownership.jsonl and the stage result' },
    stage: { type: 'string', description: 'planning | coding | review' },
    worktree: { type: 'string', description: 'Worktree path for Claude Code / Codex session adapters (defaults to cwd)' },
    branch: { type: 'string', description: 'Branch name (defaults to current branch of worktree)' },
    'repo-dir': { type: 'string', description: 'Milled repo root (defaults to the worktree\'s common git dir)' },
  },
  examples: [
    'npx tsx tools/stage-executed-model.ts --feature-dir features/<slug> --stage coding',
  ],
  run({ args }) {
    const featureDir = args['feature-dir'];
    const stage = args.stage;
    if (!featureDir) throw new Error('--feature-dir is required');
    if (!stage || !OWNERSHIP_STAGE_NAMES.has(stage)) {
      throw new Error('--stage must be one of: planning, coding, review');
    }
    const resolvedFeatureDir = resolve(featureDir);
    const worktreePath = args.worktree ? resolve(args.worktree) : process.cwd();
    const branchName = args.branch ?? gitRevParse(worktreePath, '--abbrev-ref=HEAD') ?? '';
    const repoDir = args['repo-dir'] ?? undefined;
    const existing = readStageResultSync(resolvedFeatureDir, stage as StageName);

    const resolved = resolveStageExecutedModel({
      featureDir: resolvedFeatureDir,
      stage: stage as OwnershipStage,
      worktreePath,
      branchName,
      ...(repoDir !== undefined ? { repoDir } : {}),
      existing,
      ...(existing?.agent !== undefined ? { agentHint: existing.agent ?? undefined } : {}),
    });

    if (!resolved.executedModel || resolved.evidenceStatus !== 'direct') {
      // No stdout; the caller treats this as "no evidence, fall back to
      // unattributed" (the HOK-3255 default). Diagnostic goes to stderr so
      // an operator can see the resolver's reason without parsing output.
      if (resolved.evidenceDetail) {
        console.error(`[stage-executed-model] ${resolved.evidenceStatus}: ${resolved.evidenceDetail}`);
      }
      process.exit(1);
    }
    console.log(JSON.stringify({
      source: resolved.evidenceSource,
      model: resolved.executedModel,
      status: resolved.evidenceStatus,
    }));
  },
});
