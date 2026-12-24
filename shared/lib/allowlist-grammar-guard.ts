/** Preflight guard: allowlist row grammar belongs only to source-guard. */
import type { GuardSpec } from '../../tools/lib/source-guard.ts';

export const ALLOWLIST_GRAMMAR_GUARD: GuardSpec = {
  name: 'allowlist-grammar',
  invariantDocs: ['docs/invariants/allowlist-grammar.md'],
  findingNoun: 'private allowlist row parser(s)',
  suppressionMarker: 'allow-allowlist-grammar',
  allowlistFile: 'tools/allowlist-grammar-allowlist.txt',
  invariantPaths: [
    'tools/lib/source-guard.ts', // install-paths: allow invariantPaths list, not an argv target
    'shared/lib/allowlist-grammar-guard.ts',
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
