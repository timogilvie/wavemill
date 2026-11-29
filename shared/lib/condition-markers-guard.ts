/**
 * Preflight guard for the condition-keyed marker invariant (HOK-3172),
 * extended for the eval-failure decision record (HOK-3452) and held cleanup
 * verdicts.
 *
 * `.eval-failure-decision.json` is a reconciled marker: it may only be written
 * through `marker_write` (via `eval_failure_decision_record`) and only read
 * through `eval_failure_decision_current`, which applies the marker's head and
 * runId condition. A raw write bypasses `--expires-on`; a raw read bypasses the
 * condition, so a decision from an earlier head or attempt can be acted on
 * after its evidence is gone (the defect HOK-3452 fixes).
 */
import type { GuardSpec, StructuralMatch } from '../../tools/lib/source-guard.ts';

/** A `retain` case arm that warns "keeping task state" and then returns 1. */
function findRetainArmFailures(sourceText: string, file: string): StructuralMatch[] {
  if (!file.endsWith('.sh')) return [];
  const matches: StructuralMatch[] = [];
  let warnLine = 0;
  let inRetainArm = false;
  sourceText.split(/\r?\n/).forEach((line, index) => {
    if (/^\s*(?:[\w'*-]+\|)*retain(?:ed)?(?:\|[\w'*-]+)*\)\s*$/.test(line)) inRetainArm = true;
    else if (/^\s*;;/.test(line)) inRetainArm = false;
    else if (inRetainArm && /\blog_warn\b.*keeping task state/.test(line)) warnLine = index + 1;
    else if (inRetainArm && warnLine && /^\s*return 1\b/.test(line)) matches.push({ line: warnLine });
    if (!inRetainArm) warnLine = 0;
  });
  return matches;
}

export const CONDITION_MARKERS_GUARD: GuardSpec = {
  name: 'condition-markers',
  invariantDocs: ['docs/invariants/condition-markers.md'],
  findingNoun: 'private condition-marker decision(s)',
  suppressionMarker: 'allow-condition-markers',
  allowlistFile: 'tools/condition-markers-allowlist.txt',
  invariantPaths: [
    'shared/lib/wavemill-common.sh',
    'shared/lib/condition-reconciler.sh',
    'shared/lib/condition-markers-guard.ts',
    'tools/check-condition-markers.ts', // install-paths: allow invariantPaths list, not an argv target
  ],
  patterns: [
    {
      name: 'private-retained-check-epoch',
      description: 'private last-checked epoch for a held cleanup verdict — record it with cleanup_hold_record so the reconciler expires it',
      lang: 'both',
      re: /\.retained-check-last-at|monitor_retained_check_/,
    },
    {
      name: 'held-disposition-skip-branch',
      description: 'local skip branch for a held cleanup disposition — ask cleanup_hold_current instead of re-deriving the hold',
      lang: 'sh',
      re: /^\s*(?:retained\|needs-user|needs-user\|retained)\)/,
    },
    {
      name: 'raw-eval-failure-decision-write',
      description:
        'raw write of .eval-failure-decision.json — write it through eval_failure_decision_record / marker_write so it carries a head condition and expires',
      lang: 'both',
      re: /(?=.*\.eval-failure-decision\.json)(?=.*(?:\btee\b|writeFileSync|>>?|\bprintf\b|\becho\b))/,
    },
    {
      name: 'private-eval-failure-decision-read',
      description:
        'direct read of .eval-failure-decision.json — read it through eval_failure_decision_current so a stale head/runId decision is never applied',
      lang: 'both',
      re: /\.eval-failure-decision\.json/,
    },
  ],
  structuralChecks: [
    {
      name: 'held-verdict-warn-return-one',
      description: 'a retain verdict that warns and returns non-zero every pass — record it once with cleanup_hold_record and return 0',
      find: findRetainArmFailures,
    },
  ],
  remediation: [
    'The eval-failure decision is a condition-keyed marker (HOK-3172/HOK-3452).',
    'Write it only through eval_failure_decision_record (which calls marker_write',
    'with --head and --expires-on head,operator-event), and read it only through',
    'eval_failure_decision_current, which returns it only while its head and',
    'runId still describe the current attempt.',
    'A held cleanup verdict is the cleanup-decision marker: write it with',
    'cleanup_hold_record, read it with cleanup_hold_current; the reconciler expires it.',
  ],
};
