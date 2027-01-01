/**
 * Guard spec for the stage-route-handoff invariant (HOK-3811).
 *
 * After HOK-3811, `.post-expansion-route.json` is written exclusively by
 * `writeExpandedRouteCarryingOverrides` in `shared/lib/route-artifact.ts`.
 * A bare `writeFileSync(result.outputFile, ...)` — the exact original-bug
 * form — overwrites the file and silently drops any operator overrides
 * already present in the route record.
 *
 * Two patterns:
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
    'tools/check-stage-route-handoff.ts',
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
  ],
  remediation: [
    'Replace the bare writeFileSync/writeFile call with writeExpandedRouteCarryingOverrides from',
    'shared/lib/route-artifact.ts.  That function carries operator overrides forward under the',
    'same state lock used by appendRouteOverrideToFeatureDir, so the drop can never recur.',
  ],
  ratchet: true,
  requireAllowlistReason: true,
};
