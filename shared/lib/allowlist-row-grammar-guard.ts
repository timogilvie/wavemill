/** Preflight guard: allowlist row grammar belongs only to source-guard. */
import type { GuardSpec } from '../../tools/lib/source-guard.ts';

export const ALLOWLIST_ROW_GRAMMAR_GUARD: GuardSpec = {
  name: 'allowlist-row-grammar',
  invariantDocs: ['docs/invariants/allowlist-row-grammar.md'],
  findingNoun: 'private allowlist row parser(s)',
  suppressionMarker: 'allow-allowlist-row-grammar',
  allowlistFile: 'tools/allowlist-row-grammar-allowlist.txt',
  invariantPaths: [
    'tools/lib/source-guard.ts', // install-paths: allow invariantPaths list, not an argv target
    'shared/lib/allowlist-row-grammar-guard.ts',
  ],
  patterns: [{
    name: 'private-allowlist-row-regex',
    description: 'private allowlist row grammar; use parseGuardAllowlist in tools/lib/source-guard.ts',
    lang: 'ts',
    re: /\^\(\\S\+\)[^\n]*\(\\d\+\)[^\n]*\$/,
  }, {
    name: 'private-allowlist-parser-declaration',
    description: 'private allowlist parser declaration; use parseGuardAllowlist in tools/lib/source-guard.ts',
    lang: 'ts',
    re: /^\s*(?:export\s+)?(?:async\s+)?function\s+parse\w+Allowlist\s*\(|^\s*(?:export\s+)?(?:const|let|var)\s+parse\w+Allowlist\s*=\s*(?:async\s*)?(?:\([^)]*\)|[\w$]+)\s*=>/,
  }],
  remediation: ['Use parseGuardAllowlist from tools/lib/source-guard.ts to parse allowlist rows.'],
};
