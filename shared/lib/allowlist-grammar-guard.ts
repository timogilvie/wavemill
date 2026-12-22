import type { GuardSpec } from '../../tools/lib/source-guard.ts';

/** Keep allowlist row parsing centralized in source-guard (HOK-3691). */
export const ALLOWLIST_GRAMMAR_GUARD: GuardSpec = {
  name: 'allowlist-grammar',
  findingNoun: 'private allowlist row parser(s)',
  suppressionMarker: 'allow-allowlist-grammar',
  allowlistFile: 'tools/allowlist-grammar-allowlist.txt',
  invariantDocs: ['docs/invariants/allowlist-grammar.md'],
  patterns: [{
    name: 'private-allowlist-row-regex',
    description: 'allowlist row parsing must use parseGuardAllowlist in tools/lib/source-guard.ts',
    lang: 'ts',
    re: /\\S\+.{0,40}\\d\+/,
  }],
  invariantPaths: [
    'tools/lib/source-guard.ts',
    'shared/lib/allowlist-grammar-guard.ts',
    'tools/check-allowlist-grammar.ts',
  ],
  remediation: [
    'Parse allowlist rows with parseGuardAllowlist in tools/lib/source-guard.ts.',
    'Do not create a private path/count row grammar.',
  ],
};
