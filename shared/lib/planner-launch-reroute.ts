/** Re-route a refused planner through Hokusai without a local substitute. */
import { appendFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { writePersistedContract } from './execution-contract.ts';
import { createLaunchabilityChecker } from './stage-launchability.ts';
import { mutateJsonState } from './state-mutex.ts';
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

async function recordExclusions(featureDir: string, models: string[], reason: string, at: string): Promise<string[]> {
  const updated = await mutateJsonState<{ models: Array<{ model: string; reason: string; at: string }> }>(
    join(featureDir, PLANNER_LAUNCH_EXCLUSIONS_FILE),
    (current) => {
      const existing = Array.isArray(current?.models) ? current.models : [];
      const known = new Set(existing.map((entry) => entry.model));
      return { models: [...existing, ...models.filter((model) => model && !known.has(model)).map((model) => ({ model, reason, at }))] };
    }, { createIfMissing: true, initial: { models: [] } },
  );
  return updated.models.map((entry) => entry.model);
}

/** HOK-3517: a live planner retirement prompt must be reselected by Hokusai. */
export async function rerouteRefusedPlanner(opts: RerouteRefusedPlannerOptions): Promise<RerouteRefusedPlannerResult> {
  const refused = [...new Set(opts.refusedModels.map((model) => model.trim()).filter(Boolean))];
  if (refused.length === 0) throw new Error('rerouteRefusedPlanner: at least one refused model is required');
  const from = refused[0];
  const at = (opts.now ?? new Date()).toISOString();
  const excluded = await recordExclusions(opts.featureDir, refused, opts.refusal.reason, at);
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
