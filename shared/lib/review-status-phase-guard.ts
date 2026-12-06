import type { GuardSpec } from '../../tools/lib/source-guard.ts';

/** Prevents review-result status alone from selecting the active phase. */
export const REVIEW_STATUS_PHASE_GUARD: GuardSpec = {
  name: 'post-refusal-phase',
  findingNoun: 'review-status-only phase decisions',
  suppressionMarker: 'allow-post-refusal-phase',
  allowlistFile: 'tools/post-refusal-phase-allowlist.txt',
  invariantDocs: ['docs/invariants/post-refusal-phase.md'],
  invariantPaths: ['shared/lib/review-status-phase-guard.ts', 'docs/invariants/post-refusal-phase.md'],
  patterns: [
    {
      name: 'review-status-truthiness',
      description: 'a bare non-empty review status cannot select the phase; compare the judged head and active stage',
      lang: 'sh',
      re: /\[\[\s*-n\s+["']\$\{?\w*review\w*status\w*\}?['"]\s*\]\]/i,
    },
    {
      name: 'review-result-status-ternary',
      description: 'review-result status truthiness cannot select the phase',
      lang: 'ts',
      re: /(?:reviewResult|review_result)\??\.status\s*\?\s*['"]review['"]/i,
    },
  ],
  remediation: ['resolve_phase is the single phase decision.', 'A refused verdict remains evidence; compare its reviewed head with the current head.'],
};
