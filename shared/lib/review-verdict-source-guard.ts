// allow-review-verdict-source: this file defines the invariant guard.
import type { GuardSpec } from '../../tools/lib/source-guard.ts';

export const REVIEW_VERDICT_SOURCE_GUARD: GuardSpec = {
  name: 'review-verdict-source',
  findingNoun: 'duplicate review verdict source(s)',
  suppressionMarker: 'allow-review-verdict-source',
  allowlistFile: 'tools/review-verdict-source-allowlist.txt',
  invariantPaths: [
    'shared/lib/review-verdict-source-guard.ts',
    'tools/check-' + 'review-verdict-source.ts',
  ],
  invariantDocs: ['docs/invariants/review-verdict-source.md'],
  patterns: [
    {
      name: 'analysis-findings-side-file',
      description: 'review findings must be stored in the head-keyed stage result',
      lang: 'both',
      re: /\.review-analysis-findings\.json/,
    },
    {
      name: 'agent-copied-review-verdict',
      description: 'review gate decisions must use extractReviewOutcome at the current head',
      lang: 'ts',
      re: /\breviewResult\.(?:verdict|exitCode|blockerCount)\b/,
      excludePaths: [
        'tools/review-gate-' + 'remediation-cli.ts',
        'shared/lib/native-agent/workflow-tools/command-tools.ts',
      ],
    },
    {
      name: 'jq-review-verdict-gate',
      description: 'shell must call the shared TypeScript review gate, not inspect verdict fields in jq',
      lang: 'sh',
      re: /jq[^\n]*(?:verdict|blockerCount|exitCode)[^\n]*(?:passes|infraFailure|not_ready|blocker)/,
      scopedPaths: ['shared/lib/'],
    },
    {
      name: 'agent-blocker-resolution-gate',
      description: 'gate and disposition consume tool account projection; agent resolutions cannot decide closure',
      lang: 'ts',
      re: /\breconcile(?:Tool|Review)Blockers\s*\(/,
      scopedPaths: ['shared/lib/stage-result.ts', 'shared/lib/review-gate-remediation.ts', 'tools/review-gate-remediation-cli.ts'], // install-paths: allow tracked source scope
    },
    {
      name: 'raw-review-requirements',
      description: 'review prompts use the requirements projection from buildTaskContract',
      lang: 'ts',
      re: /\b(?:PLAN_CONTEXT|TASK_PACKET_CONTEXT)\b|\bcontext\??\.(?:taskPacket|plan)\b/,
      scopedPaths: ['shared/lib/review-engine.ts'],
    },
    // HOK-3690: guard the three completion-decision seams.
    {
      name: 'review-status-completion-read',
      description: 'review completion must be decided by review_finished_decision / decideReviewFinished, not by reading the status field',
      lang: 'sh',
      re: /read_stage_status[^\n]*review[^\n]*completed|jq[^\n]*\.status\s*==\s*["']completed["'][^\n]*review|\.review-result\.json[^\n]*status.*completed/,
      scopedPaths: ['shared/lib/', 'shared/hooks/'],
    },
    {
      name: 'review-complete-marker-ref',
      description: 'the .review-complete marker has no writer and must not be referenced outside the invariant guard itself',
      lang: 'both',
      re: /\.review-complete\b/,
      scopedPaths: ['shared/', 'tools/'],
    },
    {
      name: 'review-private-completed-write',
      description: 'review --status completed must be written only by stage-result-cli.ts via decideReviewFinished; not from review-flow.ts or other harness paths',
      lang: 'ts',
      re: /updateStageResult\([^)]*\bstatus:\s*['"]completed['"][^)]*\)|writeStageResult\([^)]*status:\s*['"]completed['"][^)]*review/,
      scopedPaths: ['shared/lib/', 'tools/'],
    },
    // HOK-3779: one finding-to-record mapper and one blocker renderer.
    {
      name: 'second-review-finding-mapper',
      description: 'only reviewFindingRecords (review-analysis-identity.ts) maps review findings to records',
      lang: 'ts',
      re: /\b(?:buildFindingRecords|dispositionFromFixOutcome)\b|disposition:\s*['"]dismissed['"]\s+as\s+const|\(review\.codeReviewFindings\s*\?\?\s*\[\]\)/,
      excludePaths: ['shared/lib/review-analysis-identity.ts'],
    },
    {
      name: 'jq-openblockers-field-format',
      description: 'shell must get blocker text from review-gate-remediation-cli.ts coder-assignment, not format openBlockers fields in jq',
      lang: 'sh',
      re: /openBlockers[^\n]*\.(?:location|description|id|category)\b/,
      scopedPaths: ['shared/lib/'],
    },
  ],
  remediation: [
    'Map findings with reviewFindingRecords and render open blockers with formatReviewBlockerObligations (coder text: review-gate-remediation-cli.ts coder-assignment).',
    'Use the latest source:"tool" review iteration whose headSha matches the review head.',
    'Use review-gate-remediation-cli.ts for readiness and failure classification.',
    'Use review_finished_decision (shell) / decideReviewFinished (TS) to decide review completion.',
  ],
};
