import { getEffectiveRegistry, resolveModelRegistryKey } from './model-registry.ts';
import type { WorkflowRouteDecision } from './workflow-router.ts';

type RouteRole = 'planner' | 'coder' | 'reviewer';

/**
 * Normalizes the model IDs in a routing decision before it is persisted or
 * launched. This covers decisions received from Hokusai and decisions restored
 * from the expanded-route cache.
 *
 * - A provider-form ID (`qwen/qwen3-coder`, `qwen3-coder`) becomes the
 *   registry key the mill launches by (`qwen-3-coder`). It is the same model
 *   under another name, not a substitution: left as-is, launchability rejects
 *   it as an unknown model and the stage falls back to a different one.
 * - Lineage successor metadata never rewrites a route: model choice belongs to Hokusai.
 */
export function upgradeRouteModelSuccessors(
  decision: WorkflowRouteDecision,
  repoDir?: string,
): WorkflowRouteDecision {
  const registry = getEffectiveRegistry(repoDir);
  const renames: Array<{ role: RouteRole; from: string; to: string }> = [];
  const upgraded = { ...decision };

  for (const role of ['planner', 'coder', 'reviewer'] as const) {
    const recommended = decision[role];
    const from = recommended ? resolveModelRegistryKey(registry, recommended) : recommended;
    if (from !== recommended) {
      upgraded[role] = from;
      renames.push({ role, from: recommended, to: from });
    }
  }

  if (renames.length === 0) return decision;

  return {
    ...upgraded,
    reasoning: [
      ...decision.reasoning,
      ...renames.map(({ role, from, to }) =>
        `Read ${role} model ${from} as registry model ${to} (same model, provider-form ID).`,
      ),
    ],
  };
}
