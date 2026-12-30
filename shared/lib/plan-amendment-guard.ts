// allow-plan-amendment: this file *is* the plan amendment guard; its pattern
// table names the avoided artifacts. It is auto-excluded from its own scan.
/**
 * Preflight guard for the plan amendment invariant (HOK-3781):
 * Plan amendments are proposed via tools/propose-plan-amendment.ts and applied
 * via tools/apply-plan-amendment.ts. The amendment is recorded in .plan-amendment-proposal.json,
 * applied to plan.md's "## Files to Modify" section, and re-approved through the existing
 * plan approval rule. This consolidates all amendment writes to one path.
 *
 * Forbidden:
 * - Direct writes to .plan-amendment-proposal.json outside the amendment tools
 * - Direct modifications to "## Files to Modify" section outside plan-amendment.ts
 * - Any coder-owned edits to plan.md during amendments (the mill applies changes)
 */
import type { GuardSpec } from '../../tools/lib/source-guard.ts';

export const PLAN_AMENDMENT_GUARD: GuardSpec = {
  name: 'plan-amendment',
  invariantDocs: ['docs/invariants/plan-amendment.md'],
  findingNoun: 'plan amendment write(s) outside the designated path',
  suppressionMarker: 'allow-plan-amendment',
  allowlistFile: 'tools/plan-amendment-allowlist.txt',
  invariantPaths: [
    'shared/lib/plan-amendment.ts',
    'shared/lib/plan-amendment-guard.ts',
    'shared/lib/plan-amendment.test.ts',
    'tools/propose-plan-amendment.ts', // install-paths: allow invariantPaths list, not an argv target
    'tools/apply-plan-amendment.ts', // install-paths: allow invariantPaths list, not an argv target
  ],
  patterns: [
    {
      name: 'proposal-json-write',
      description: 'Only tools/propose-plan-amendment.ts writes .plan-amendment-proposal.json via writePlanAmendmentProposal',
      lang: 'both',
      re: /\.plan-amendment-proposal\.json/,
    },
    {
      name: 'scope-refusal-add-path-advice',
      description: 'Deleted advice (HOK-3781): never tell the coder to add a path to the plan\'s Files to Modify list — voids the plan approval. Propose an amendment instead.',
      lang: 'both',
      re: /add\s+(?:the\s+path|a\s+path)\s+to\s+the\s+plan(?:'s)?\s+Files\s+to\s+Modify\s+list/i,
    },
    {
      name: 'packet-first-fallback',
      description: 'Deleted fallback (HOK-3781): the plan-governs decision must not drop to packet-first (undefined) on a binding check failure alone — a voided approval is reported, never silently replaced. See buildTaskContract\'s wasApproved/bindingCheck/voided split in shared/lib/task-contract.ts.',
      lang: 'ts',
      scopedPaths: ['shared/lib/task-contract.ts'],
      re: /\.ok\s*\?\s*\w*[Pp]lan\w*\s*:\s*undefined\b/,
    },
  ],
  remediation: [
    'All plan amendments go through one path: tools/propose-plan-amendment.ts (coder proposes), tools/apply-plan-amendment.ts (mill applies).',
    'The proposal is written by propose-plan-amendment.ts calling writePlanAmendmentProposal.',
    'The amendment is applied by apply-plan-amendment.ts calling applyPlanAmendment, which calls appendFilesToModify.',
    'No other site writes these artifacts (HOK-3781).',
  ],
};
