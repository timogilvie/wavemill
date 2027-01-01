import type { GuardSpec, StructuralMatch } from '../../tools/lib/source-guard.ts';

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
      name: 'filter-not-applied',
      description: 'touch-set builder does not apply isTaskWorkPath or filterTaskWorkPaths filter',
      lang: 'ts',
      re: /(?:predictTouchSetDeterministic|computeBranchOwnTouchSet|expandDeclaredPaths)\s*\([^)]*\)(?:(?!filterTaskWorkPaths|isTaskWorkPath).)*?return\s+{/,
      scopedPaths: ['shared/lib/touch-set-predictor.ts', 'shared/lib/in-flight-touch-sets.ts'],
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
      description: 'held detail constructed by unioning in-flight files (should be overlap only)',
      lang: 'ts',
      re: /\.\.\.\s*(?:match\.files|inflight\.files)|new\s+Set\s*\(\s*\[\s*\.\.\./,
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
  ],
};
