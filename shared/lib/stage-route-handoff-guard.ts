/**
 * Guard spec for the stage-route-handoff invariant (HOK-3811).
 *
 * After HOK-3811, `.post-expansion-route.json` is written exclusively by
 * `writeExpandedRouteCarryingOverrides` in `shared/lib/route-artifact.ts`.
 * A bare `writeFileSync(result.outputFile, ...)` — the exact original-bug
 * form — overwrites the file and silently drops any operator overrides
 * already present in the route record.
 *
 * Three patterns:
 *
 * (b1) **raw-expanded-route-write-result-outputFile**: the exact site of the
 *   original bug — `writeFileSync(result.outputFile, ...)`.  After the fix,
 *   no non-exempt TS file may call `writeFileSync` with `result.outputFile`.
 *   The allowed writer is `route-artifact.ts` (the guard exempts that file).
 *
 * (b2) **raw-expanded-route-write-literal-path**: `writeFileSync(` or
 *   `writeFile(` with the literal string `'post-expansion-route.json'` or
 *   `".post-expansion-route.json"`.  Catches a new call that uses a literal
 *   path instead of a variable.
 *
 * (a) **hardcoded-apply-stage-model**: a shell-side phase_config_write_stages
 *   call that passes a literal model string to `--coder`, `--planner`, or
 *   `--reviewer` (i.e., a quoted token or single-quoted literal immediately
 *   after the flag).  This catches the exact shape of the original bug on
 *   the shell side: a future edit inside apply that reintroduces a
 *   non-variable model argument bypasses the route-record decision path.
 *   Legitimate writers pass the variable assigned from
 *   `route_record_executed_model` / `record_coder` / `coder_model` / etc.
 *
 * See docs/invariants/route-override-record.md for the full invariant text.
 */
import type { GuardSpec } from '../../tools/lib/source-guard.ts';

export const STAGE_ROUTE_HANDOFF_GUARD: GuardSpec = {
  name: 'stage-route-handoff',
  findingNoun: 'raw expanded-route write(s) outside writeExpandedRouteCarryingOverrides',
  suppressionMarker: 'allow-stage-route-handoff',
  allowlistFile: 'tools/stage-route-handoff-allowlist.txt',
  invariantPaths: [
    'shared/lib/route-artifact.ts', // the one authorised writer
    'shared/lib/stage-route-handoff-guard.ts',
    'tools/check-stage-route-handoff.ts', // install-paths: allow guard self-reference in invariantPaths exempt list
  ],
  invariantDocs: ['docs/invariants/route-override-record.md'],
  patterns: [
    {
      name: 'raw-expanded-route-write-result-outputFile',
      description:
        'Call writeExpandedRouteCarryingOverrides instead of writeFileSync(result.outputFile, ...)',
      lang: 'ts',
      re: /writeFileSync\s*\(\s*result\.outputFile/,
    },
    {
      name: 'raw-expanded-route-write-literal-path',
      description:
        'Call writeExpandedRouteCarryingOverrides instead of writing .post-expansion-route.json directly',
      lang: 'ts',
      re: /(?:writeFileSync|writeFile)\s*\(\s*['"`][^'"` ]*\.post-expansion-route\.json/,
    },
    {
      name: 'hardcoded-apply-stage-model',
      description:
        'phase_config_write_stages must receive --coder/--planner/--reviewer from a variable derived from route_record_executed_model (never a hard-coded model literal)',
      lang: 'sh',
      // Flag --coder/--planner/--reviewer followed by a bare literal: a
      // single- or double-quoted string, or a bareword starting with a
      // letter (model ids always begin with a letter).  A `$var` or `"$var"`
      // does not match.
      re: /phase_config_write_stages\b[^\n]*\s--(?:coder|planner|reviewer)\s+(?:'[^']+'|"[A-Za-z][^"]*"|[A-Za-z][A-Za-z0-9._-]*)(?!\S*\$)/,
    },
  ],
  remediation: [
    'Replace the bare writeFileSync/writeFile call with writeExpandedRouteCarryingOverrides from',
    'shared/lib/route-artifact.ts.  That function carries operator overrides forward under the',
    'same state lock used by appendRouteOverrideToFeatureDir, so the drop can never recur.',
    '',
    'For the shell pattern: assign the role model to a variable (usually from',
    'route_record_executed_model or the fresh expanded-route value) and pass',
    'the variable — "$coder_model", "$record_coder" — to phase_config_write_stages.',
  ],
  ratchet: true,
  requireAllowlistReason: true,
};
