/** Re-route a refused planner through Hokusai without a local substitute. */
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { writePersistedContract } from './execution-contract.ts';
import { createLaunchabilityChecker } from './stage-launchability.ts';
import { mutateJsonState } from './state-mutex.ts';
import { readMarker, writeMarker } from './transient-marker.ts';
import { currentOperatorEventSeq } from './tend-attempt-fact.ts';
import { routeWorkflowAuto, type RouteWorkflowOptions, type WorkflowRouteDecision } from './workflow-router.ts';
import { readRoutingPrompt } from './coder-launch-reroute.ts';

export const PLANNER_LAUNCH_EXCLUSIONS_FILE = '.planner-launch-exclusions.json';
export type PlannerRouteFn = (prompt: string, options: RouteWorkflowOptions) => Promise<WorkflowRouteDecision>;
export interface RerouteRefusedPlannerOptions {
  repoDir: string; featureDir: string; issue: string; refusedModels: string[];
  refusal: { reason: string }; route?: PlannerRouteFn; routeOptions?: Partial<RouteWorkflowOptions>; now?: Date;
}
export type RerouteRefusedPlannerResult =
  | { status: 'rerouted'; from: string; to: string; agent: string; source: 'router'; reason: string; excluded: string[] }
  | { status: 'no-eligible'; from: string; reason: string; excluded: string[] };

function exclusionEntries(featureDir: string): Array<{ model: string; reason: string; at: string }> {
  const status = readMarker({ path: join(featureDir, PLANNER_LAUNCH_EXCLUSIONS_FILE), kind: 'planner-launch-exclusions' });
  if (status.status === 'present' && Array.isArray(status.payload.detail?.models)) {
    return status.payload.detail.models.filter((entry): entry is { model: string; reason: string; at: string } =>
      Boolean(entry) && typeof entry === 'object' && typeof entry.model === 'string' && typeof entry.reason === 'string' && typeof entry.at === 'string',
    );
  }
  // Read the pre-marker shape once so an upgrade retains exclusions written by
  // an earlier launch in this task.
  try {
    const legacy = JSON.parse(readFileSync(join(featureDir, PLANNER_LAUNCH_EXCLUSIONS_FILE), 'utf8')) as { models?: unknown };
    return Array.isArray(legacy.models)
      ? legacy.models.filter((entry): entry is { model: string; reason: string; at: string } => Boolean(entry) && typeof entry === 'object' && typeof entry.model === 'string' && typeof entry.reason === 'string' && typeof entry.at === 'string')
      : [];
  } catch { return []; }
}

function recordExclusions(repoDir: string, featureDir: string, models: string[], reason: string, at: string): string[] {
  const existing = exclusionEntries(featureDir);
  const known = new Set(existing.map((entry) => entry.model));
  const entries = [...existing, ...models.filter((model) => model && !known.has(model)).map((model) => ({ model, reason, at }))];
  let headSha = '';
  try {
    headSha = execFileSync('git', ['-C', repoDir, 'rev-parse', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    // The operator-event condition still expires a marker created by a
    // fixture or recovery directory without a git worktree.
  }
  writeMarker({ path: join(featureDir, PLANNER_LAUNCH_EXCLUSIONS_FILE), kind: 'planner-launch-exclusions' }, {
    headSha,
    reason,
    detail: { models: entries },
    condition: { expiresOn: ['head', 'operator-event'], operatorEventSeq: currentOperatorEventSeq(featureDir) },
  });
  return entries.map((entry) => entry.model);
}

/** HOK-3517: a live planner retirement prompt must be reselected by Hokusai. */
export async function rerouteRefusedPlanner(opts: RerouteRefusedPlannerOptions): Promise<RerouteRefusedPlannerResult> {
  const refused = [...new Set(opts.refusedModels.map((model) => model.trim()).filter(Boolean))];
  if (refused.length === 0) throw new Error('rerouteRefusedPlanner: at least one refused model is required');
  const from = refused[0];
  const at = (opts.now ?? new Date()).toISOString();
  const excluded = recordExclusions(opts.repoDir, opts.featureDir, refused, opts.refusal.reason, at);
  const launchable = createLaunchabilityChecker({ repoDir: opts.repoDir, now: opts.now });
  const routeOptions: RouteWorkflowOptions & { repoDir: string } = {
    ...opts.routeOptions, repoDir: opts.repoDir, issueId: opts.issue, excludeModels: excluded, now: opts.now, skipDifficultyClassification: true,
  };
  let candidate = '';
  try {
    const decision = await (opts.route ?? routeWorkflowAuto)(readRoutingPrompt(opts.featureDir), routeOptions);
    candidate = decision.planner?.trim() ?? '';
  } catch {
    // There is deliberately no local fallback: Hokusai owns planner selection.
  }
  if (!candidate || excluded.includes(candidate) || !launchable(candidate, 'planning').ok) {
    return { status: 'no-eligible', from, reason: opts.refusal.reason, excluded };
  }
  const written = await writePersistedContract({
    featureDir: opts.featureDir, repoDir: opts.repoDir,
    stages: [{ stageRole: 'planning', model: candidate, selectedAt: at, extra: { launchSubstitution: { from, to: candidate, reason: opts.refusal.reason, source: 'router', at } } }],
    routeOverride: { source: 'launchability', reason: opts.refusal.reason, at },
  });
  const routingComplete = join(opts.featureDir, '.routing-complete');
  if (existsSync(routingComplete)) await mutateJsonState<Record<string, unknown>>(routingComplete, (current) => ({ ...current, planner: candidate }));
  appendFileSync(join(opts.featureDir, '.route-substitutions.jsonl'), `${JSON.stringify({ issue: opts.issue, role: 'planner', from, to: candidate, reason: opts.refusal.reason, source: 'router', at })}\n`);
  return { status: 'rerouted', from, to: candidate, agent: written.stages.planning?.agent ?? '', source: 'router', reason: opts.refusal.reason, excluded };
}
