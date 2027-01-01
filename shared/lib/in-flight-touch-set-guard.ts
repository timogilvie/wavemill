import { isCommentLine, type GuardSpec, type StructuralMatch } from '../../tools/lib/source-guard.ts';

const TOOL = 'tools/compute-in-flight-touch-set.ts'; // install-paths: allow guarded tool path is its invariant identity
const PHASE = /phase|planning/i;

/** Lines that bring a workflow phase into the gate, its job, or a call to either. */
function shellPhaseUses(source: string): StructuralMatch[] {
  const matches: StructuralMatch[] = [];
  let inside = false;
  let continued = false;
  source.split(/\r?\n/).forEach((line, index) => {
    if (/^in_flight_touch_set_\w+\(\)/.test(line)) inside = true;
    const relevant = inside || continued || /in_flight_touch_set_(?:gate|job_run)\b|compute-in-flight-touch-set/.test(line);
    const found = relevant && !/^\s*#/.test(line) ? PHASE.exec(line) : null;
    if (found) matches.push({ line: index + 1, column: found.index + 1, detail: found[0] });
    if (/^}/.test(line)) inside = false;
    continued = relevant && /\\$/.test(line);
  });
  return matches;
}

const TOUCH_SET_BUILDER_DEF = /\bfunction\s+(predictTouchSetDeterministic|computeBranchOwnTouchSet|expandDeclaredPaths)\b/;

/**
 * A builder function's whole body (brace-counted from its definition line)
 * that never mentions `filterTaskWorkPaths`/`isTaskWorkPath`. A single-line
 * regex cannot see this: the call and the eventual `return` are always on
 * separate lines, and {@link scanSource} (`tools/lib/source-guard.ts`) tests
 * each line independently.
 */
function touchSetFilterMissing(source: string): StructuralMatch[] {
  const matches: StructuralMatch[] = [];
  const lines = source.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    if (isCommentLine(lines[i], false)) continue;
    const defMatch = TOUCH_SET_BUILDER_DEF.exec(lines[i]);
    if (!defMatch) continue;
    let depth = 0;
    let opened = false;
    let sawFilter = false;
    for (let j = i; j < lines.length; j += 1) {
      if (!isCommentLine(lines[j], false) && /filterTaskWorkPaths|isTaskWorkPath/.test(lines[j])) sawFilter = true;
      for (const ch of lines[j]) {
        if (ch === '{') { depth += 1; opened = true; }
        else if (ch === '}') depth -= 1;
      }
      if (opened && depth <= 0) break;
    }
    if (!sawFilter) {
      matches.push({ line: i + 1, column: (defMatch.index ?? 0) + 1, detail: defMatch[0] });
    }
  }
  return matches;
}

/** HOK-3660: one function decides which files an in-flight task owns, whatever its phase. */
export const IN_FLIGHT_TOUCH_SET_GUARD: GuardSpec = {
  name: 'in-flight-touch-set',
  findingNoun: 'second answer(s) to which files an in-flight task owns',
  suppressionMarker: 'allow-in-flight-touch-set',
  allowlistFile: 'tools/in-flight-touch-set-allowlist.txt',
  invariantPaths: [
    'shared/lib/in-flight-touch-sets.ts',
    'shared/lib/in-flight-touch-set-guard.ts',
    'shared/lib/plan-queue-utils.ts',
  ],
  invariantDocs: ['docs/invariants/in-flight-touch-set.md'],
  remediation: ['Call computeInFlightTouchSet (declared scope plus branch diff) in every phase.'],
  patterns: [
    {
      name: 'touch-set-phase-switch',
      description: 'the touch-set tool reads a workflow phase',
      lang: 'ts',
      re: PHASE,
      scopedPaths: [TOOL],
    },
    {
      name: 'touch-set-private-prediction',
      description: 'the touch-set tool predicts on its own; use computeInFlightTouchSet',
      lang: 'ts',
      re: /predictTouchSetDeterministic/,
      scopedPaths: [TOOL],
    },
    {
      name: 'touch-set-diff-only',
      description: 'branch diff used as the whole touch set; use computeInFlightTouchSet',
      lang: 'ts',
      re: /computeBranchOwnTouchSet/,
    },
    {
      name: 'wavemill-path-literal',
      description: 'hardcoded .wavemill/ path string or private ignore array, bypassing millOwnedEntry',
      lang: 'ts',
      re: /['\"]\.wavemill\/|DEFAULT_IGNORE_PATTERNS\s*=\s*\[/,
      scopedPaths: ['shared/lib/touch-set-predictor.ts', 'shared/lib/in-flight-touch-sets.ts'],
    },
    {
      name: 'held-detail-union',
      description: 'held detail reads the in-flight task\'s whole file list (should be the overlap only)',
      lang: 'ts',
      re: /\binflight\.files\b|\bmergeFiles\s*\(/,
      scopedPaths: ['shared/lib/plan-queue-utils.ts'],
    },
  ],
  structuralChecks: [
    {
      name: 'touch-set-phase-plumbing',
      description: 'workflow phase passed to the in-flight touch-set gate or job',
      paths: ['shared/lib/monitor-async-jobs.sh', 'shared/lib/wavemill-monitor.sh'],
      find: shellPhaseUses,
    },
    {
      name: 'filter-not-applied',
      description: 'touch-set builder does not apply isTaskWorkPath or filterTaskWorkPaths filter',
      scopedPaths: ['shared/lib/touch-set-predictor.ts', 'shared/lib/in-flight-touch-sets.ts'],
      find: touchSetFilterMissing,
    },
  ],
};
