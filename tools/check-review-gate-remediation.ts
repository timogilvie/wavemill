#!/usr/bin/env -S npx tsx
/**
 * Preflight guard (HOK-2890): enforce review-gate remediation decision unification.
 *
 * Forbidden:
 * - `isRemediable` / `isReviewRemediable` / `isGateRemediable` or any
 *   `canBeRemediated` / `isRecoverable` scoped to review-gate — these are
 *   competing private classifiers; the one disposition lives in
 *   `shared/lib/review-gate-remediation.ts`.
 * - Review-specific notifiers and pane messages. Deliver repair guidance
 *   in the relaunched coder's prompt.
 *
 * Usage: npx tsx tools/check-review-gate-remediation.ts [repoRoot]
 */
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runGuardCli } from './lib/source-guard.ts';
import type { GuardSpec } from './lib/source-guard.ts';

const __filename = fileURLToPath(import.meta.url);
const defaultRepoRoot = join(dirname(__filename), '..');

const REVIEW_GATE_REMEDIATION_GUARD: GuardSpec = {
  name: 'review-gate-remediation',
  findingNoun: 'private review-gate remediation classifier(s)',
  suppressionMarker: 'allow-review-gate-remediation',
  allowlistFile: 'tools/review-gate-remediation-allowlist.txt',
  invariantPaths: [
    'shared/lib/review-gate-remediation.ts',
    'shared/lib/review-gate-remediation.test.ts',
    './tools/review-gate-remediation-cli.ts', // install-paths: allow metadata-only string
    './tools/check-review-gate-remediation.ts', // install-paths: allow metadata-only string
  ],
  patterns: [
    {
      name: 'private-remediability-classifier',
      description:
        'isRemediable / isReviewRemediable / isGateRemediable is a competing private classifier; use decideReviewGateRemediation / dispositionFromReviewArtifactSignals.',
      lang: 'ts',
      re: /function\s+(?:isRemediable|isReviewRemediable|isGateRemediable|isReviewGateRemediable)\s*\(/,
    },
    {
      name: 'notify-review-scope-agent-reintroduction',
      description:
        'Deliver review remediation in the coder launch prompt.',
      lang: 'both',
      re: /\bnotify_review_scope_agent\b|\bnotify_review_rejection_agent\b|\bnotify_review_agent\b/,
    },
    {
      name: 'review-gate-pane-send',
      description:
        'Review remediation must travel in the coder launch prompt.',
      lang: 'sh',
      re: /wavemill_pane_send_message\s+[^\n]*(?:review-gate|review_gate|review-scope-stop|review-gate-remediation)/,
    },
  ],
  remediation: [
    'The review-gate remediation decision is centralized in shared/lib/review-gate-remediation.ts.',
    'Deliver guidance in the coder launch prompt.',
    'Pre-D7a review artifacts without typed findings[] route through',
    'dispositionFromReviewArtifactSignals, which preserves review_result_infra_failure semantics.',
  ],
};

if (process.argv[1] === __filename) {
  runGuardCli(REVIEW_GATE_REMEDIATION_GUARD, process.argv[2] ?? defaultRepoRoot);
}
