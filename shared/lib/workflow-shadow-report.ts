import { latestWorkflowDecisions, type WorkflowDecision } from './workflow-classifier.ts';

export function buildWorkflowShadowReport(records: WorkflowDecision[]) {
  records = latestWorkflowDecisions(records);
  const resolved = records.filter((r) => Boolean(r.resolution));
  const byWorkflow = Object.fromEntries(['direct', 'standard', 'investigate', 'interactive', 'operate', 'decompose'].map((workflow) => {
    const rows = resolved.filter((r) => r.proposal.workflow === workflow);
    const overrides = rows.filter((r) => r.resolution?.source === 'override');
    return [workflow, { resolved: rows.length, overrides: overrides.length, overrideRate: rows.length ? overrides.length / rows.length : null }];
  }));
  const confusion: Record<string, Record<string, number>> = {};
  for (const row of resolved) {
    const proposed = row.proposal.workflow;
    const human = row.resolution!.choice;
    confusion[proposed] ??= {};
    confusion[proposed][human] = (confusion[proposed][human] ?? 0) + 1;
  }
  return {
    totalRecords: records.length,
    resolved: resolved.length,
    unresolved: records.length - resolved.length,
    overrides: resolved.filter((r) => r.resolution?.source === 'override').length,
    overrideRate: resolved.length ? resolved.filter((r) => r.resolution?.source === 'override').length / resolved.length : null,
    byProposedWorkflow: byWorkflow,
    confusion,
    safetyCounter: resolved.filter((r) => ['operate', 'decompose'].includes(r.resolution!.choice) && r.proposal.workflow === 'direct').length,
    classifierErrors: records.filter((r) => r.provenance.kind === 'fallback').length,
  };
}
