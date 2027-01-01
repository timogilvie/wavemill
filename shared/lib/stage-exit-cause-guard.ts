/**
 * Preflight guard for the one stage-exit-cause invariant (HOK-3746).
 *
 * "What ended this stage attempt, and is it the model's fault?" is decided
 * once, from the typed exit fact (`artifacts.exitEvidence`), inside
 * `shared/lib/failure-policy.ts` and `shared/lib/arm-failure-taxonomy.ts`.
 * This guard fails on the three ways that decision crept back out:
 *
 * 1. `exit-stamp-wording-regex` — a new regex literal, anywhere outside the
 *    taxonomy/policy pair, that matches the old stamp prose
 *    (`interrupted:` + `agent` + `stopped incomplete` / `settled without`).
 *    Reintroducing this is reintroducing wording-based kind detection.
 * 2. `arm-fault-without-exit-evidence` — a call to `classifyArmFault(` whose
 *    argument object has no `exitEvidence` key, in one of the three reader
 *    modules the issue names as already agreeing with `attributionFor`
 *    (`arm-reliability.ts`, `fleet-incident-correlation.ts`,
 *    `terminal-arm-feedback.ts`). `failure-policy.ts`'s own call sites are
 *    excluded as invariant source. Scoped to these three deliberately: many
 *    other `classifyArmFault` callers (certification canaries, selection-
 *    health diagnostics, eval budget scoring) synthesize a fault class with
 *    no stage-agent disposition in scope at all, so a repo-wide version of
 *    this check would fire on legitimate, unrelated code rather than on a
 *    reader that is actually supposed to agree with the settled-without-
 *    result policy.
 * 3. `private-arm-failure-kind-list` — an array/set literal outside
 *    `arm-failure-taxonomy.ts` that repeats most of `ArmFailureKind`
 *    verbatim — the `VALID_KINDS` shape a prior fix deleted. The threshold
 *    is deliberately high: several legitimate, unrelated vocabularies
 *    (challenge-validity reasons, fleet-correlation kind subsets, the
 *    native stage-failure-envelope cause union) incidentally share a
 *    handful of string tokens with `ArmFailureKind` without being a copy of
 *    the acceptance list; only a near-total duplicate is the bug shape.
 */
import type { GuardSpec, StructuralMatch } from '../../tools/lib/source-guard.ts';
import { ARM_FAILURE_KINDS } from './arm-failure-taxonomy.ts';

const CALL_NAME = 'classifyArmFault';

function lineOf(sourceText: string, index: number): number {
  return sourceText.slice(0, index).split('\n').length;
}

/** Text of a balanced `(...)` call starting at `openParenIndex` (the `(` itself). */
function matchingCallText(sourceText: string, openParenIndex: number): string {
  let depth = 0;
  let i = openParenIndex;
  for (; i < sourceText.length; i += 1) {
    if (sourceText[i] === '(') depth += 1;
    else if (sourceText[i] === ')') {
      depth -= 1;
      if (depth === 0) return sourceText.slice(openParenIndex, i + 1);
    }
  }
  return sourceText.slice(openParenIndex);
}

/**
 * The readers the issue names as already agreeing with `attributionFor` by
 * passing `exitEvidence` (HOK-3442/HOK-3688 root cause: a reader that
 * disagrees with the policy). Not every `classifyArmFault` caller belongs
 * here — see the file header.
 */
const EXIT_EVIDENCE_READER_PATHS = [
  'shared/lib/arm-reliability.ts',
  'shared/lib/fleet-incident-correlation.ts',
  'shared/lib/terminal-arm-feedback.ts',
] as const;

const ARM_FAULT_WITHOUT_EXIT_EVIDENCE: StructuralCheckLike = {
  name: 'arm-fault-without-exit-evidence',
  description: `${CALL_NAME}( call does not pass exitEvidence — fault class must derive from the typed exit fact, not be re-decided per call site`,
  paths: EXIT_EVIDENCE_READER_PATHS,
  find(sourceText) {
    const matches: StructuralMatch[] = [];
    const callRe = new RegExp(`\\b${CALL_NAME}\\s*\\(`, 'g');
    let m: RegExpExecArray | null;
    while ((m = callRe.exec(sourceText)) !== null) {
      const openParenIndex = m.index + m[0].length - 1;
      const callText = matchingCallText(sourceText, openParenIndex);
      if (!callText.includes('exitEvidence')) {
        matches.push({ line: lineOf(sourceText, m.index) });
      }
    }
    return matches;
  },
};

/** A minimal `StructuralCheck` shape, named locally so this file need not re-export the type. */
interface StructuralCheckLike {
  name: string;
  description: string;
  paths?: readonly string[];
  find(sourceText: string, file: string): StructuralMatch[];
}

/**
 * Two or more `ARM_FAILURE_KINDS` members quoted inside one `[...]` or
 * `Set([...])` literal — the shape of the deleted `VALID_KINDS` copy.
 */
const PRIVATE_ARM_FAILURE_KIND_LIST: StructuralCheckLike = {
  name: 'private-arm-failure-kind-list',
  description: 'array/set literal repeats ArmFailureKind members verbatim — derive the accepted set from ARM_FAILURE_KINDS instead of copying it',
  find(sourceText) {
    const matches: StructuralMatch[] = [];
    const bracketRe = /\[/g;
    let m: RegExpExecArray | null;
    while ((m = bracketRe.exec(sourceText)) !== null) {
      const openIndex = m.index;
      let depth = 0;
      let end = openIndex;
      for (let i = openIndex; i < sourceText.length; i += 1) {
        if (sourceText[i] === '[') depth += 1;
        else if (sourceText[i] === ']') {
          depth -= 1;
          if (depth === 0) { end = i; break; }
        }
      }
      if (end === openIndex) continue;
      const body = sourceText.slice(openIndex + 1, end);
      // Only literal arrays spanning a few lines are plausible kind copies;
      // a huge bracketed region (e.g. a whole module) is something else.
      if (body.length > 4000) continue;
      // A handful of shared domain tokens (e.g. 'provider-credit-exhausted'
      // in a credit/quota subset) is normal vocabulary overlap, not a kind-
      // list copy; require most of the taxonomy before flagging.
      const threshold = Math.ceil(ARM_FAILURE_KINDS.length * 0.6);
      let hits = 0;
      for (const kind of ARM_FAILURE_KINDS) {
        const quoted = new RegExp(`['"\`]${kind.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}['"\`]`);
        if (quoted.test(body)) hits += 1;
        if (hits >= threshold) break;
      }
      if (hits >= threshold) matches.push({ line: lineOf(sourceText, openIndex) });
    }
    return matches;
  },
};

export const STAGE_EXIT_CAUSE_GUARD: GuardSpec = {
  name: 'stage-exit-cause',
  findingNoun: 'stage-exit-cause bypass(es)',
  suppressionMarker: 'allow-stage-exit-cause',
  allowlistFile: 'tools/stage-exit-cause-allowlist.txt',
  invariantPaths: [
    'shared/lib/arm-failure-taxonomy.ts',
    'shared/lib/failure-policy.ts',
    'shared/lib/stage-agent-disposition.ts',
    'shared/lib/stage-exit-cause-guard.ts',
    'tools/check-stage-exit-cause.ts', // install-paths: allow invariantPaths list, not an argv target
  ],
  patterns: [
    {
      name: 'exit-stamp-wording-regex',
      description: 'a regex literal matching the old "Interrupted: … agent … stopped incomplete / settled without" stamp wording — the kind comes from exitEvidence, never from re-parsing the display text',
      lang: 'ts',
      re: /\/[^/\n]*interrupted:[^/\n]*(?:stopped incomplete|settled without)[^/\n]*\//i,
    },
  ],
  structuralChecks: [ARM_FAULT_WITHOUT_EXIT_EVIDENCE, PRIVATE_ARM_FAILURE_KIND_LIST],
  remediation: [
    'HOK-3746: the exit kind and fault class are derived once, from the typed',
    'exitEvidence fact (sessionStarted / exitedSource / ownTurnEnded) carried on',
    'the stage-agent disposition, not from parsing stamp prose. Pass',
    'exitEvidence into classifyArmFault/attributionFor; derive accepted kinds',
    'from ARM_FAILURE_KINDS (shared/lib/arm-failure-taxonomy.ts).',
  ],
};
