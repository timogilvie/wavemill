import type { GuardSpec, StructuralMatch } from '../../tools/lib/source-guard.ts';

const LAUNCHERS = ['launch_review_phase', 'launch_review_for_missing_evidence', 'relaunch_review_after_infra_recovery'];
const LAUNCHER_RE = new RegExp(`(?<![\\w$])(${LAUNCHERS.join('|')})(?![\\w(])`);
const GATE_RE = /(?<![\w$])launch_review_at_head(?![\w(])/;

/**
 * A launcher may only appear as the command `launch_review_at_head` runs. The
 * gate may sit on an earlier physical line of the same `\`-continued command.
 */
export function ungatedReviewLaunches(sourceText: string): StructuralMatch[] {
  const matches: StructuralMatch[] = [];
  let command = '';
  sourceText.split(/\r?\n/).forEach((text, index) => {
    if (/^\s*#/.test(text)) return;
    const launcher = LAUNCHER_RE.exec(text);
    const before = command + (launcher ? text.slice(0, launcher.index) : '');
    if (launcher && !GATE_RE.test(before) && !/\bdeclare\s+-F\s+$/.test(before)) {
      matches.push({ line: index + 1, column: launcher.index + 1, detail: launcher[1] });
    }
    command = text.endsWith('\\') ? command + text.slice(0, -1) : '';
  });
  return matches;
}

export const REVIEW_LAUNCH_DECISION_GUARD: GuardSpec = {
  name: 'review-launch-decision',
  findingNoun: 'review launch(es) that bypass the one launch decision',
  suppressionMarker: 'allow-review-launch-decision',
  allowlistFile: 'tools/review-launch-decision-allowlist.txt',
  invariantPaths: [
    'shared/lib/review-launch-decision-guard.ts',
    'tools/check-review-launch-decision.ts', // install-paths: allow invariantPaths list, not an argv target
  ],
  invariantDocs: ['docs/invariants/review-launch-decision.md'],
  patterns: [],
  structuralChecks: [{
    name: 'ungated-review-launch',
    description: 'an automatic review launch must run through launch_review_at_head',
    scopedPaths: ['shared/lib/'],
    find: (sourceText, file) => (file.endsWith('.sh') ? ungatedReviewLaunches(sourceText) : []),
  }],
  remediation: [
    'Run the launch as: launch_review_at_head <issue> <feature_dir> <wt_dir> <launcher> <args...>',
    'It returns 6 when review_launch_needed holds the launch; treat 6 as "ask again next pass".',
  ],
};
