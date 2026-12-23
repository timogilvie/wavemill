/**
 * Preflight guard for the one-mill-code-currency invariant (HOK-3749):
 * "is the running mill on the code it merges into?" is answered once, by
 * I11-mill-code-behind-base in shared/lib/state-invariants.ts, over the
 * `millCodeSha` that `wavemill_record_mill_code_sha` (wavemill-common.sh) writes and the
 * staleness facts that `wavemill_base_ref_local_staleness_json`
 * (wavemill-common.sh) computes.
 *
 * Forbidden elsewhere:
 *   - reading the preflight's local-vs-origin staleness fields with jq to
 *     decide or warn (the deleted startup warn twins);
 *   - asking the install's git for its HEAD or a rev-list against it.
 */
import type { GuardSpec } from '../../tools/lib/source-guard.ts';

export const MILL_CODE_CURRENCY_GUARD: GuardSpec = {
  name: 'mill-code-currency',
  invariantDocs: ['docs/invariants/mill-code-currency.md'],
  findingNoun: 'private mill-code currency comparison(s) outside I11',
  suppressionMarker: 'allow-mill-code-currency',
  allowlistFile: 'tools/mill-code-currency-allowlist.txt',
  invariantPaths: [
    'shared/lib/wavemill-common.sh',
    'shared/lib/state-invariants.ts',
    'tools/state-invariants.ts', // install-paths: allow invariantPaths list, not an argv target
    'shared/lib/mill-code-currency-guard.ts',
  ],
  patterns: [
    {
      name: 'preflight-staleness-read',
      description: 'jq read of a preflight `.local*` staleness field — log through wavemill_base_ref_report; I11-mill-code-behind-base raises the gap',
      lang: 'sh',
      re: /\bjq\b.*['"]\.local(?:BehindOrigin|AheadOfOrigin|CheckedOut|CheckoutPath|FastForwarded)\b/,
    },
    {
      name: 'preflight-staleness-field',
      description: '`.localBehindOrigin` / `.localCheckedOut` read in TypeScript — mill-code currency is I11-mill-code-behind-base',
      lang: 'ts',
      re: /\.local(?:BehindOrigin|AheadOfOrigin|CheckedOut|FastForwarded)\b/,
    },
    {
      name: 'install-git-revision',
      description: 'git rev-parse / rev-list against the install — the install HEAD is recorded once as millCodeSha and compared only by I11',
      lang: 'both',
      re: /(?:WAVEMILL_INSTALL_DIR|resolveWavemillInstallDir\(\)).*\brev-(?:parse|list)\b|\brev-(?:parse|list)\b.*(?:WAVEMILL_INSTALL_DIR|resolveWavemillInstallDir\(\))/,
    },
  ],
  remediation: [
    'The mill records its code SHA once (wavemill_record_mill_code_sha → workflow-state .millCodeSha) and',
    'I11-mill-code-behind-base (shared/lib/state-invariants.ts) is its only evaluator; it reaches the',
    'operator through the urgent-finding → incident → attention path. Log the base preflight with',
    'wavemill_base_ref_report; never compare the install against origin privately.',
  ],
};
