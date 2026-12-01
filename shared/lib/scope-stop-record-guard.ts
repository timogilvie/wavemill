// allow-scope-stop-record: this is the invariant definition.
/**
 * Invariant (HOK-3457, HOK-3545): every review scope-guard refusal records a
 * typed `.review-scope-stop.json` finding through `writeMarker`; the reviewer
 * restores the refused paths, records each as a `scope-violation` finding in
 * the review result and finishes with a verdict. No prompt may tell the agent
 * to wait, pause, or exit on a scope stop. See docs/invariants/scope-stop-record.md.
 */
import type { GuardSpec } from '../../tools/lib/source-guard.ts';

export const SCOPE_STOP_RECORD_GUARD: GuardSpec = {
  name: 'scope-stop-record',
  findingNoun: 'scope-stop regressions',
  invariantDocs: ['docs/invariants/scope-stop-record.md'],
  suppressionMarker: 'allow-scope-stop-record',
  allowlistFile: 'tools/scope-stop-record-allowlist.txt',
  invariantPaths: [
    'shared/lib/scope-stop-record-guard.ts',
    'tools/check-scope-stop-record.ts', // install-paths: allow invariantPaths list, not an argv target
    'tools/check-review-scope.ts', // install-paths: allow invariantPaths list, not an argv target
  ],
  patterns: [
    {
      name: 'stop-review-fix-committing',
      lang: 'both',
      re: /stop\s+review-fix\s+committing/i,
      description:
        'Old scope-stop phrasing; the reviewer records the refusal as a finding and finishes the review.',
    },
    {
      name: 'exit-on-scope-stop',
      lang: 'both',
      re: /exit\s+1\s+immediately/i,
      description:
        'HOK-3545: exiting on a scope stop ends the review stage without a verdict and loops review → coding; '
        + 'record a scope-violation finding and finish the review instead.',
    },
    {
      name: 'wait-on-scope-violation',
      lang: 'both',
      re: /\b(?:wait|pause)\s+for\s+(?:the\s+)?(?:operator|scope)/i,
      description:
        'Scope-stop handling must not wait for an operator; the mill returns the task to coding automatically.',
    },
  ],
  remediation: [
    'HOK-3457: let the scope-stop producer (tools/check-review-scope.ts) write .review-scope-stop.json;',
    'HOK-3545: the reviewer restores refused paths, records each as a scope-violation finding and finishes the review',
    '— never "exit 1 immediately", "stop review-fix committing" or "wait".',
  ],
};
