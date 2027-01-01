---
title: File-list parser
rule: "`extractPredictedFiles` (`task-packet-utils.ts`) alone reads declared file lists."
guard: tools/check-file-list-parser.ts
group: ops
---

# File-list parser

`file-list-parser-guard.ts` `FILE_LIST_PARSER_GUARD` / `tools/check-file-list-parser.ts` — The file-list-parser invariant (HOK-3782, enforced by HOK-3236): every component that reads a declared file list (`Key Files`, `Files to Modify`) uses `extractPredictedFiles` from `shared/lib/task-packet-utils.ts` as the single implementation. A second private parser re-introduces the disagreement that caused scope guard to refuse `wavemill` declared in a plan without a `./` prefix (HOK-3692): one site returned it, another dropped it.

The guard scans tracked production source (excluding test files, `features/`, `node_modules/`, `worktrees/`) for:

- `function extractFilePaths(` — private re-implementation of file-list extraction
- `function extractPathFromLine(` — private path-from-line extractor
- Non-exported `function extractPathCandidates(` — private declared-list re-parser
- `const PATH_LIKE = ` — private PATH_LIKE regex used for declared-list filtering

The invariant source (`shared/lib/task-packet-utils.ts`, `shared/lib/file-list-parser-guard.ts`, `tools/check-file-list-parser.ts`) is never scanned.

**Convention:** New code that reads declared file lists calls `extractPredictedFiles(markdown)`. Free-text path extraction (tokens in descriptions, not structured lists) uses `extractPathCandidates` from `touch-set-predictor.ts`. Suppress a single justified exception with `// allow-file-list-parser: <reason>`.
