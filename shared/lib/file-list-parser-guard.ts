// allow-file-list-parser: this file *is* the file-list-parser guard;
// its pattern table names every forbidden shape.
/**
 * Preflight guard (HOK-3782, enforced by HOK-3236): fail on a new private
 * implementation that re-parses declared file lists outside
 * `extractPredictedFiles` in `task-packet-utils.ts`.
 *
 * The canonical reader is `extractPredictedFiles` (HOK-3471, HOK-3660).
 * Scope guard, overlap predictor, size estimator and validator all read
 * declared file lists through it. A second parser re-introduces the disagreement
 * this change fixed (HOK-3782).
 *
 * Suppress one line with `// allow-file-list-parser: <reason>`.
 */
import type { GuardSpec } from '../../tools/lib/source-guard.ts';

export const FILE_LIST_PARSER_GUARD: GuardSpec = {
  name: 'file-list-parser',
  invariantDocs: ['docs/invariants/file-list-parser.md'],
  findingNoun: 'private file-list parser(s)',
  suppressionMarker: 'allow-file-list-parser',
  allowlistFile: 'tools/file-list-parser-allowlist.txt',
  invariantPaths: [
    'shared/lib/file-list-parser-guard.ts',
    'shared/lib/task-packet-utils.ts',
    'tools/check-file-list-parser.ts', // install-paths: allow invariantPaths list, not an argv target
  ],
  excludedPrefixes: [
    'features/',
    '.wavemill/',
    'node_modules/',
    'worktrees/',
    'spike/',
    '.git/',
    'shared/validators/',
  ],
  remediation: [
    'Use `extractPredictedFiles` from `shared/lib/task-packet-utils.ts` to read declared file lists.',
    'If only free-text path extraction is needed, use `extractPathCandidates` from `touch-set-predictor.ts`.',
  ],
  patterns: [
    {
      name: 'private-extractFilePaths',
      description: 'Private re-implementation of file-list extraction; use extractPredictedFiles instead',
      lang: 'ts',
      re: /function extractFilePaths\(/,
    },
    {
      name: 'private-extractPathFromLine',
      description: 'Private path-from-line extractor; use extractPredictedFiles instead',
      lang: 'ts',
      re: /function extractPathFromLine\(/,
    },
    {
      name: 'private-extractPathCandidates-local',
      description: 'Non-exported extractPathCandidates re-parses declared lists; use extractPredictedFiles instead',
      lang: 'ts',
      // Matches a non-exported (local) function named extractPathCandidates.
      re: /^(?!export\b).*function extractPathCandidates\(/,
    },
    {
      name: 'private-PATH_LIKE-declared-list',
      description: 'Private PATH_LIKE regex for declared file-list parsing; use extractPredictedFiles instead',
      lang: 'ts',
      re: /const PATH_LIKE\s*=/,
    },
  ],
};
